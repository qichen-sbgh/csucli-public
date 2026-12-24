'use strict';

const { load } = require('cheerio');
const { CookieJar } = require('tough-cookie');
const { CommandError } = require('../../core/errors');
const { discardBody } = require('../../core/http');
const { encryptPassword, loginForm } = require('../../auth/cas-form');
const { IDENTITY } = require('../../auth/cas-session');
const { LibzwClient } = require('./libzw');
const { OpacClient } = require('./opac');
const { LIBZW_BASE, OPAC_BASE, OPAC_HOST } = require('./session');

const BROKER = 'https://cas.csu.edu.cn';
const CHAOXING_AUTH = 'https://unified-auth.chaoxing.com';
const LOGIN_PATH = '/authserver/login';
const AUTH_ERROR = { exit: 4, actionUrl: `${IDENTITY}${LOGIN_PATH}` };
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const EXTRA_VERIFICATION = /(?:新设备(?:登录|验证)|设备验证|手机验证|短信验证|二次认证|多因素认证|multi.factor authentication|verify your (?:phone|device))/i;
const CREDENTIALS_REJECTED = /(?:用户名|账号|帐号|学号|工号)\s*(?:或|与|和|\/)\s*密码\s*(?:错误|不正确|有误)|(?:invalid|incorrect) (?:username or password|credentials)/i;
const CAPTCHA_REJECTED = /(?:验证码\s*(?:输入|校验)?\s*(?:错误|有误|不正确|无效|过期|已过期|失败)|(?:invalid|incorrect|expired)\s+(?:image\s+)?captcha|captcha\s+(?:is|are)?\s*(?:invalid|incorrect|expired))/i;
const LOGIN_FLOW_EXPIRED = /(?:(?:会话|登录页面|认证流程)\s*(?:已(?:经)?)?(?:过期|失效|超时)|(?:login|authentication) (?:flow|session) (?:has )?expired)/i;
const ERROR_SELECTORS = '[id="formErrorTip"], [id="showErrorTip"], [id="showWarnTip"], [id="captchaErrorTip"], [id="pwdErrorTip"], [role="alert"]';

function contentType(response) {
  return (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
}

function normalizeUrl(value) {
  const url = value instanceof URL ? new URL(value.href) : new URL(value);
  if (url.protocol === 'http:' && url.hostname === 'ca.csu.edu.cn' && url.pathname === LOGIN_PATH) {
    url.protocol = 'https:';
  }
  return url;
}

function browserRequired() {
  return new CommandError(
    'AUTH_BROWSER_REQUIRED',
    '请在浏览器打开中南大学统一身份认证，按学校提示完成手机验证或其他步骤；网页会话不会自动导入 CLI。',
    AUTH_ERROR,
  );
}

function createBrowser(request, { allowed, report } = {}) {
  const jar = new CookieJar();

  async function send(initial, { method = 'GET', body, headers, follow = true, stage } = {}) {
    let url = normalizeUrl(initial);
    let verb = method;
    let payload = body;
    for (let hop = 0; hop <= 25; hop += 1) {
      if (!allowed.includes(url.origin) || url.username || url.password) {
        throw new CommandError('AUTH_FAILED', '认证请求跳转到非预期的地址，已停止。', AUTH_ERROR);
      }
      const requestHeaders = new Headers({ 'Accept-Language': 'zh-CN,zh;q=0.9', ...(hop === 0 ? headers : {}) });
      const cookie = jar.getCookieStringSync(url.href);
      if (cookie) requestHeaders.set('Cookie', cookie);
      const response = await request(url, { method: verb, body: payload, headers: requestHeaders });
      for (const line of response.headers.getSetCookie()) {
        jar.setCookieSync(line, url.href, { ignoreError: true });
      }
      report?.({ stage: stage || 'login', site: url.hostname, method: verb, status: response.status });
      const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null;
      if (!follow || !location) return { response, url };
      let next;
      try {
        next = normalizeUrl(new URL(location, url));
      } catch {
        await discardBody(response);
        throw new CommandError('AUTH_FAILED', '认证重定向未提供有效地址。', AUTH_ERROR);
      }
      await discardBody(response);
      url = next;
      if (response.status === 303 || ([301, 302].includes(response.status) && verb === 'POST')) {
        verb = 'GET';
        payload = undefined;
      }
    }
    throw new CommandError('AUTH_FAILED', '认证重定向次数超过限制。', AUTH_ERROR);
  }

  return { jar, send };
}

async function submitCas(browser, { loginUrl, readCredentials, captcha, report }) {
  const login = await browser.send(loginUrl, { stage: 'login_page' });
  if (!login.response.ok || login.url.origin !== IDENTITY || login.url.pathname !== LOGIN_PATH ||
      contentType(login.response) !== 'text/html') {
    await discardBody(login.response);
    throw new CommandError('AUTH_FAILED', '学校统一身份认证未返回登录页。', AUTH_ERROR);
  }
  const document = load(await login.response.text());
  const { action, fields, salt } = loginForm(document, login.url, false);
  const { username, password } = await readCredentials();

  const checkUrl = new URL('/authserver/checkNeedCaptcha.htl', IDENTITY);
  checkUrl.searchParams.set('username', username);
  checkUrl.searchParams.set('_', String(Date.now()));
  const check = await browser.send(checkUrl, {
    stage: 'captcha_check',
    follow: false,
    headers: { Referer: login.url.href, 'X-Requested-With': 'XMLHttpRequest' },
  });
  let needsCaptcha = false;
  if (check.response.ok) {
    const type = contentType(check.response);
    if (type === 'text/plain' || type === 'application/json' || type.endsWith('+json')) {
      const data = await check.response.json().catch(() => null);
      if (typeof data?.isNeed === 'boolean') needsCaptcha = data.isNeed;
    } else {
      await discardBody(check.response);
    }
  } else {
    await discardBody(check.response);
  }

  if (needsCaptcha) {
    if (!captcha) {
      throw new CommandError(
        'CAPTCHA_REQUIRED',
        '学校要求图片验证码。请在交互终端运行 csucli library login（不要加 --json）。',
        AUTH_ERROR,
      );
    }
    const imageUrl = new URL(`/authserver/getCaptcha.htl?${Date.now()}`, IDENTITY);
    const image = await browser.send(imageUrl, {
      stage: 'captcha_image', follow: false, headers: { Referer: login.url.href },
    });
    if (!image.response.ok || !contentType(image.response).startsWith('image/')) {
      await discardBody(image.response);
      throw new CommandError('AUTH_FAILED', '无法获取学校验证码图片。', AUTH_ERROR);
    }
    const code = String(await captcha(Buffer.from(await image.response.arrayBuffer()))).trim();
    if (!code) throw new CommandError('AUTH_FAILED', '验证码不能为空。', AUTH_ERROR);
    fields.set('captcha', code);
  }

  fields.set('username', username);
  fields.set('password', encryptPassword(password, salt));
  report?.({ stage: 'password_form', captcha_required: needsCaptcha });
  const result = await browser.send(action, {
    method: 'POST',
    body: fields,
    stage: 'password_submit',
    headers: { Origin: IDENTITY, Referer: login.url.href },
  });
  if (result.url.origin === IDENTITY && result.url.pathname === LOGIN_PATH) {
    if (contentType(result.response) === 'text/html') {
      const page = load(await result.response.text());
      page('script, style, template, [hidden], [aria-hidden="true"]').remove();
      const tips = page(ERROR_SELECTORS).map((_, node) => page(node).text().trim()).get().filter(Boolean);
      const failureText = tips.length ? tips.join('\n') : page.root().text();
      if (EXTRA_VERIFICATION.test(failureText)) throw browserRequired();
      if (CAPTCHA_REJECTED.test(failureText)) {
        throw new CommandError('CAS_CAPTCHA_REJECTED', '学校提示验证码错误或过期。请重新登录并查看本次新生成的图片。', AUTH_ERROR);
      }
      if (LOGIN_FLOW_EXPIRED.test(failureText)) {
        throw new CommandError('CAS_LOGIN_FLOW_EXPIRED', '学校提示本次登录会话已失效，请重新发起登录。', AUTH_ERROR);
      }
      if (CREDENTIALS_REJECTED.test(failureText)) {
        throw new CommandError('AUTH_CREDENTIALS_REJECTED', '学校明确拒绝了账号或密码。', AUTH_ERROR);
      }
    } else {
      await discardBody(result.response);
    }
    throw new CommandError('AUTH_FAILED', '学校未确认登录成功。可在中南大学统一身份认证页面检查账号和登录要求。', AUTH_ERROR);
  }
  return result;
}

function jwtGroupCode(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt).split('.')[1] || '', 'base64url').toString('utf8'));
    return typeof payload.groupCode === 'string' ? payload.groupCode : '';
  } catch {
    return '';
  }
}

async function loginLibzw(request, { readCredentials, captcha, report } = {}) {
  if (typeof readCredentials !== 'function') throw new TypeError('readCredentials is required');
  const browser = createBrowser(request, { allowed: [IDENTITY, BROKER, LIBZW_BASE], report });
  const result = await submitCas(browser, { loginUrl: `${LIBZW_BASE}/v4/login/cas`, readCredentials, captcha, report });
  if (!result.response.ok || result.url.origin !== LIBZW_BASE) {
    await discardBody(result.response);
    throw new CommandError('AUTH_FAILED', '图书馆座位系统未确认登录成功，未保存会话。', AUTH_ERROR);
  }
  const casToken = new URLSearchParams((result.url.hash || '').split('?')[1] || '').get('cas');
  await discardBody(result.response);
  if (!casToken) throw new CommandError('AUTH_FAILED', '图书馆座位系统登录回跳未返回认证票据，未保存会话。', AUTH_ERROR);
  const exchange = await request(new URL('/v4/login/user', LIBZW_BASE), {
    method: 'POST',
    headers: new Headers({ 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }),
    body: JSON.stringify({ cas: casToken }),
  });
  const payload = await exchange.json().catch(() => null);
  const token = payload?.data?.member?.token;
  if (!exchange.ok || payload?.code !== 0 || typeof token !== 'string' || !token) {
    throw new CommandError('AUTH_FAILED', '图书馆座位系统票据换取失败，未保存会话。', AUTH_ERROR);
  }
  let profile;
  try {
    const info = await new LibzwClient(request, token).my();
    profile = { name: info.name, student_id: info.student_id };
  } catch {
    throw new CommandError('AUTH_FAILED', '图书馆座位系统会话验证失败，未保存登录状态。', AUTH_ERROR);
  }
  return { session: { token }, profile };
}

async function loginOpac(request, { readCredentials, captcha, report } = {}) {
  if (typeof readCredentials !== 'function') throw new TypeError('readCredentials is required');
  const browser = createBrowser(request, { allowed: [IDENTITY, BROKER, OPAC_BASE, CHAOXING_AUTH], report });
  const refer = `${OPAC_BASE}/find/sso/login/csu/0?pageType=6&navigation=1`;
  const init = await browser.send(`${OPAC_BASE}/csu_sso/login_auth/init?refer=${encodeURIComponent(refer)}`, { stage: 'login_page' });
  await discardBody(init.response);
  const service = `${OPAC_BASE}/csu_sso/login_auth/cas/csu/index`;
  const result = await submitCas(browser, {
    loginUrl: `${IDENTITY}/authserver/login?service=${encodeURIComponent(service)}`,
    readCredentials, captcha, report,
  });
  if (!result.response.ok || result.url.origin !== OPAC_BASE) {
    await discardBody(result.response);
    throw new CommandError('AUTH_FAILED', '图书馆 OPAC 未确认登录成功，未保存会话。', AUTH_ERROR);
  }
  const html = await result.response.text();
  let firstReferer = refer;
  const referMatch = html.match(/var firstReferer = ([^;]+);/);
  if (referMatch) {
    try {
      firstReferer = JSON.parse(referMatch[1]);
    } catch {}
  }
  const param = {};
  const paramPattern = /param\["([^"]+)"\]\s*=\s*([^;]+);/g;
  let match;
  while ((match = paramPattern.exec(html))) {
    const raw = match[2].trim();
    if (raw.startsWith('"')) {
      try {
        param[match[1]] = JSON.parse(raw);
      } catch {
        param[match[1]] = '';
      }
    } else if (/^-?\d+$/.test(raw)) {
      param[match[1]] = raw;
    } else {
      param[match[1]] = '';
    }
  }
  if (!param.data || !param.time || !param.enc) {
    throw new CommandError('AUTH_FAILED', '图书馆 OPAC 统一认证参数缺失，未保存会话。', AUTH_ERROR);
  }
  const separator = firstReferer.includes('?') ? '&' : '?';
  const target = `${firstReferer}${separator}data=${param.data}&time=${param.time}&enc=${param.enc}`;
  const query = new URLSearchParams();
  query.set('refer', target);
  for (const [key, value] of Object.entries(param)) query.set(key, value);
  const unified = await browser.send(`${CHAOXING_AUTH}/login_auth/csu/login?${query.toString()}`, { stage: 'login_page' });
  const unifiedHtml = await unified.response.text();
  const jump = unifiedHtml.match(/window\.location\s*=\s*'([^']+)'/);
  if (!jump) throw new CommandError('AUTH_FAILED', '超星统一认证未返回跳转地址，未保存会话。', AUTH_ERROR);
  const back = await browser.send(jump[1], { stage: 'login_page' });
  await discardBody(back.response);
  if (back.url.origin !== OPAC_BASE) {
    throw new CommandError('AUTH_FAILED', '图书馆 OPAC 登录回跳地址异常，未保存会话。', AUTH_ERROR);
  }
  const hashQuery = new URLSearchParams((back.url.hash || '').split('?')[1] || '');
  const jwt = hashQuery.get('jwt');
  const jwtHeader = hashQuery.get('jwtHeader');
  if (!jwt || !jwtHeader) {
    throw new CommandError('AUTH_FAILED', '图书馆 OPAC 未返回登录令牌，未保存会话。', AUTH_ERROR);
  }
  const cookies = browser.jar.getCookiesSync(`${OPAC_BASE}/`)
    .filter(cookie => cookie.domain === OPAC_HOST || cookie.domain === `.${OPAC_HOST}`)
    .map(cookie => ({ name: cookie.key, value: cookie.value, domain: OPAC_HOST, path: cookie.path || '/' }));
  const session = { jwt, jwt_header: jwtHeader, group_code: jwtGroupCode(jwt) || '800388', cookies };
  let profile;
  try {
    const client = new OpacClient(request, session);
    const info = await client.userInfo();
    if (!session.group_code) session.group_code = await client.groupCode();
    profile = { name: info.name, student_id: info.student_id };
  } catch {
    throw new CommandError('AUTH_FAILED', '图书馆 OPAC 会话验证失败，未保存登录状态。', AUTH_ERROR);
  }
  return { session, profile };
}

async function loginLibrary(request, options = {}) {
  const libzw = await loginLibzw(request, options);
  const opac = await loginOpac(request, options);
  const session = {
    schema_version: 1,
    libzw: libzw.session,
    opac: opac.session,
  };
  return { session, profile: libzw.profile || opac.profile };
}

module.exports = { loginLibrary, loginLibzw, loginOpac };
