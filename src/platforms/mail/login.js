'use strict';

const { load } = require('cheerio');
const { CookieJar } = require('tough-cookie');
const { CommandError } = require('../../core/errors');
const { discardBody } = require('../../core/http');
const { encryptPassword, loginForm } = require('../../auth/cas-form');
const { IDENTITY } = require('../../auth/cas-session');
const { MailClient } = require('./client');
const { MAIL_ORIGIN } = require('./session');

const BROKER = 'https://cas.csu.edu.cn';
const SERVICE_URL = `${MAIL_ORIGIN}/coremail/cmcu_addon/sso.jsp`;
const LOGIN_PATH = '/authserver/login';
const AUTH_ERROR = { exit: 4, actionUrl: `${IDENTITY}${LOGIN_PATH}` };
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const EXTRA_VERIFICATION = /(?:新设备(?:登录|验证)|设备验证|手机验证|短信验证|二次认证|多因素认证|multi.factor authentication|verify your (?:phone|device))/i;
const CREDENTIALS_REJECTED = /(?:用户名|账号|帐号|学号|工号)\s*(?:或|与|和|\/)\s*密码\s*(?:错误|不正确|有误)|(?:invalid|incorrect) (?:username or password|credentials)/i;
const CAPTCHA_REJECTED = /(?:验证码\s*(?:输入|校验)?\s*(?:错误|有误|不正确|无效|过期|已过期|失败)|(?:invalid|incorrect|expired)\s+(?:image\s+)?captcha|captcha\s+(?:is\s+)?(?:invalid|incorrect|expired))/i;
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

function allowed(url) {
  return [IDENTITY, BROKER, MAIL_ORIGIN].includes(url.origin) && !url.username && !url.password;
}

function siteName(url) {
  if (url.origin === IDENTITY) return 'identity';
  if (url.origin === BROKER) return 'broker';
  if (url.origin === MAIL_ORIGIN) return 'platform';
  return 'other';
}

function browserRequired() {
  return new CommandError(
    'AUTH_BROWSER_REQUIRED',
    '请在浏览器打开中南大学统一身份认证，按学校提示完成手机验证或其他步骤；网页会话不会自动导入 CLI。',
    AUTH_ERROR,
  );
}

async function loginMail(request, { readCredentials, captcha, report } = {}) {
  if (typeof readCredentials !== 'function') throw new TypeError('readCredentials is required');
  const jar = new CookieJar();

  async function send(initial, { method = 'GET', body, headers, follow = true, stage } = {}) {
    let url = normalizeUrl(initial);
    let verb = method;
    let payload = body;
    for (let hop = 0; hop <= 16; hop += 1) {
      if (!allowed(url)) {
        throw new CommandError('AUTH_FAILED', '认证请求跳转到非预期的地址，已停止。', AUTH_ERROR);
      }
      const requestHeaders = new Headers({ 'Accept-Language': 'zh-CN,zh;q=0.9', ...(hop === 0 ? headers : {}) });
      const cookie = jar.getCookieStringSync(url.href);
      if (cookie) requestHeaders.set('Cookie', cookie);
      const response = await request(url, { method: verb, body: payload, headers: requestHeaders });
      for (const line of response.headers.getSetCookie()) {
        jar.setCookieSync(line, url.href, { ignoreError: true });
      }
      const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null;
      let next = null;
      if (location) {
        try {
          next = normalizeUrl(new URL(location, url));
        } catch {}
      }
      const type = contentType(response);
      report?.({
        stage: stage || 'login',
        site: siteName(url),
        method: verb,
        status: response.status,
        response: type === 'text/html' ? 'html' : type || 'other',
        ...(next && { redirect: siteName(next) }),
      });
      if (!follow || !location) return { response, url };
      await discardBody(response);
      if (!next) throw new CommandError('AUTH_FAILED', '认证重定向未提供有效地址。', AUTH_ERROR);
      url = next;
      if (response.status === 303 || ([301, 302].includes(response.status) && verb === 'POST')) {
        verb = 'GET';
        payload = undefined;
      }
    }
    throw new CommandError('AUTH_FAILED', '认证重定向次数超过限制。', AUTH_ERROR);
  }

  const login = await send(SERVICE_URL, { stage: 'login_page' });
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
  const check = await send(checkUrl, {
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
        '学校要求图片验证码。请在交互终端运行 csucli mail login（不要加 --json）。',
        AUTH_ERROR,
      );
    }
    const imageUrl = new URL(`/authserver/getCaptcha.htl?${Date.now()}`, IDENTITY);
    const image = await send(imageUrl, {
      stage: 'captcha_image',
      follow: false,
      headers: { Referer: login.url.href },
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
  const result = await send(action, {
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
  if (!result.response.ok || result.url.origin !== MAIL_ORIGIN || !result.url.pathname.startsWith('/coremail/')) {
    await discardBody(result.response);
    throw new CommandError('AUTH_FAILED', '邮箱未确认登录成功，未保存会话。', AUTH_ERROR);
  }
  await discardBody(result.response);

  function mailCookies() {
    return jar.getCookiesSync(`${MAIL_ORIGIN}/coremail/`)
      .filter(cookie => cookie.domain === 'mail.csu.edu.cn' || cookie.domain === '.mail.csu.edu.cn')
      .map(cookie => ({ name: cookie.key, value: cookie.value, domain: 'mail.csu.edu.cn', path: cookie.path || '/' }));
  }
  let cookies = mailCookies();
  if (!cookies.some(cookie => cookie.name === 'Coremail.sid')) {
    const sid = result.url.searchParams.get('sid');
    if (result.url.origin === MAIL_ORIGIN && sid) {
      const landing = await send(new URL(`/coremail/XT5/index.jsp?sid=${encodeURIComponent(sid)}`, MAIL_ORIGIN), {
        stage: 'mail_landing',
      });
      await discardBody(landing.response);
      cookies = mailCookies();
    }
  }
  if (!cookies.some(cookie => cookie.name === 'Coremail.sid' && cookie.value)) {
    throw new CommandError('AUTH_FAILED', '邮箱登录回跳未返回有效会话，请稍后重试。', AUTH_ERROR);
  }
  const session = { schema_version: 1, base_url: MAIL_ORIGIN, cookies };
  let profile;
  try {
    profile = await new MailClient(request, session).profile();
  } catch {
    throw new CommandError('AUTH_FAILED', '邮箱会话验证失败，未保存登录状态。', AUTH_ERROR);
  }
  return { session, profile };
}

module.exports = { loginMail };
