'use strict';

const { load } = require('cheerio');
const { CommandError, object } = require('../core/errors');
const { discardBody, jsonBody } = require('../core/http');
const { BROKER, contentType, createCasFlow } = require('./cas-flow');
const { encryptPassword, loginForm } = require('./cas-form');
const { CAS_LOGIN_URL: BROWSER_LOGIN_URL, IDENTITY, PASSWORD_PATH } = require('./cas-session');

const AUTH_ERROR = { exit: 4 };
const CAS_HOME_URL = `${IDENTITY}/authserver/index.do`;
const EXTRA_VERIFICATION = /(?:新设备(?:登录|验证)|设备验证|手机验证|短信验证|二次认证|多因素认证|multi.factor authentication|verify your (?:phone|device))/i;
const CREDENTIALS_REJECTED = /(?:用户名|账号|帐号|学号|工号)\s*(?:或|与|和|\/)\s*密码\s*(?:错误|不正确|有误)|(?:invalid|incorrect) (?:username or password|credentials)/i;
const CAPTCHA_REJECTED = /(?:验证码\s*(?:输入|校验)?\s*(?:错误|有误|不正确|无效|过期|已过期|失败)|(?:invalid|incorrect|expired)\s+(?:image\s+)?captcha|captcha\s+(?:is\s+)?(?:invalid|incorrect|expired))/i;
const LOGIN_FLOW_EXPIRED = /(?:(?:会话|登录页面|认证流程)\s*(?:已(?:经)?)?(?:过期|失效|超时)|(?:login|authentication) (?:flow|session) (?:has )?expired)/i;
const LOGIN_ERROR_SELECTOR = '[id="formErrorTip"], [id="showErrorTip"], [id="showWarnTip"], [id="captchaErrorTip"], [id="pwdErrorTip"], [role="alert"]';

function authError(message = '统一身份认证未完成。若需扫码或二次验证，请使用学校网页。') {
  return new CommandError('AUTH_FAILED', message, AUTH_ERROR);
}

function browserRequired() {
  return new CommandError(
    'AUTH_BROWSER_REQUIRED',
    '请在浏览器打开中南大学统一身份认证，按学校提示完成手机验证或其他步骤；网页会话不会自动导入 CLI。',
    { ...AUTH_ERROR, actionUrl: BROWSER_LOGIN_URL },
  );
}

async function incompleteLogin({ response, url }, submitted = false, report) {
  const rejectedSubmission = submitted && [200, 400, 401].includes(response.status) &&
    url.origin === IDENTITY && url.pathname === PASSWORD_PATH;
  const errorOptions = { ...AUTH_ERROR, actionUrl: BROWSER_LOGIN_URL };
  let hasPasswordForm = false;
  let hasErrorHint = false;
  if (contentType(response) === 'text/html') {
    const document = load(await response.text());
    document('script, style, template, [hidden], [aria-hidden="true"]').remove();
    const pageText = document.root().text();
    const tips = document(LOGIN_ERROR_SELECTOR).map((_, node) => document(node).text().trim()).get().filter(Boolean);
    hasPasswordForm = document('form#pwdFromId').length > 0;
    hasErrorHint = tips.length > 0;
    const failureText = tips.length ? tips.join('\n') : pageText;
    if (EXTRA_VERIFICATION.test(failureText) ||
        (response.ok && [IDENTITY, BROKER].includes(url.origin) && url.pathname !== PASSWORD_PATH)) {
      throw browserRequired();
    }
    if (rejectedSubmission) {
      if (CAPTCHA_REJECTED.test(failureText)) {
        throw new CommandError('CAS_CAPTCHA_REJECTED', '学校提示验证码错误或过期。需要重新认证时，请在终端查看本次新生成的图片。', AUTH_ERROR);
      }
      if (LOGIN_FLOW_EXPIRED.test(failureText)) {
        throw new CommandError('CAS_LOGIN_FLOW_EXPIRED', '学校提示本次登录会话已失效。请在需要时重新发起登录。', AUTH_ERROR);
      }
      if (CREDENTIALS_REJECTED.test(failureText)) {
        throw new CommandError('AUTH_CREDENTIALS_REJECTED', '学校明确拒绝了账号或密码。', errorOptions);
      }
    }
  } else {
    await discardBody(response);
  }
  if (rejectedSubmission && response.status === 401) {
    report?.({ stage: 'cas_rejection', has_password_form: hasPasswordForm, has_error_hint: hasErrorHint });
    throw new CommandError('AUTH_FAILED', '学校 CAS 在表单提交后返回 HTTP 401，CLI 未识别到具体拒绝原因。', errorOptions);
  }
  throw new CommandError('AUTH_FAILED', '学校未确认登录成功。可在中南大学统一身份认证页面检查账号和登录要求。', errorOptions);
}

async function captchaRequired(flow, username, referer) {
  const url = new URL('/authserver/checkNeedCaptcha.htl', IDENTITY);
  url.searchParams.set('username', username);
  url.searchParams.set('_', String(Date.now()));
  const check = await flow.send(url, {
    stage: 'captcha_check', headers: { Referer: referer, 'X-Requested-With': 'XMLHttpRequest' },
  });
  const type = contentType(check.response);
  if (type === 'text/html' || check.url.origin !== url.origin || check.url.pathname !== url.pathname) {
    return incompleteLogin(check);
  }
  if (check.response.ok && (type === 'text/plain' || type === 'application/json' || type.endsWith('+json'))) {
    const data = await check.response.json().catch(() => null);
    if (typeof object(data)?.isNeed === 'boolean') return data.isNeed;
  } else {
    await discardBody(check.response);
  }
  throw new CommandError('CAS_CAPTCHA_CHECK_FAILED', '无法确认学校是否要求图片验证码，未提交密码。', {
    ...AUTH_ERROR, actionUrl: BROWSER_LOGIN_URL,
  });
}

async function submitPassword(flow, login, {
  readCredentials, captcha, report, rememberCas, followRedirects, captchaCommand = 'csucli auth login',
}) {
  if (login.url.origin !== IDENTITY || login.url.pathname !== PASSWORD_PATH ||
      !login.response.ok || contentType(login.response) !== 'text/html') {
    return incompleteLogin(login);
  }
  const document = load(await login.response.text());
  if (!document('form#pwdFromId').length) {
    document('script, style, template').remove();
    if (EXTRA_VERIFICATION.test(document.root().text())) throw browserRequired();
  }
  const { action, fields, salt } = loginForm(document, login.url, rememberCas);
  const { username, password } = await readCredentials();
  const referer = new URL(login.url);
  referer.hash = '';
  const needsCaptcha = await captchaRequired(flow, username, referer.href);
  if (needsCaptcha) {
    if (!captcha) {
      throw new CommandError(
        'CAPTCHA_REQUIRED',
        `学校要求本人识别图片验证码。请在交互终端运行 ${captchaCommand}（不要加 --json）。`,
        AUTH_ERROR,
      );
    }
    const imageUrl = new URL(`/authserver/getCaptcha.htl?${Date.now()}`, IDENTITY);
    const image = await flow.send(imageUrl, {
      stage: 'captcha_image', followRedirects: false, headers: { Referer: referer.href },
    });
    if (!image.response.ok || !contentType(image.response).startsWith('image/')) {
      await discardBody(image.response);
      throw authError('无法获取学校验证码图片。');
    }
    const code = (await captcha(Buffer.from(await image.response.arrayBuffer()))).trim();
    if (!code) throw authError('验证码不能为空。');
    fields.set('captcha', code);
  }
  fields.set('username', username);
  fields.set('password', encryptPassword(password, salt));
  const rememberRequested = fields.get('rememberMe') === 'true';
  report?.({ stage: 'password_form', captcha_required: needsCaptcha, remember_requested: rememberRequested });
  const result = await flow.send(action, {
    method: 'POST', body: fields, stage: 'password_submit', followRedirects,
    headers: { Origin: IDENTITY, Referer: referer.href },
  });
  return { result, rememberRequested };
}

function isCasLanding({ response, url }) {
  const location = response.headers.get('location');
  if (url.href !== BROWSER_LOGIN_URL || ![302, 303].includes(response.status) || !location) return false;
  try {
    return new URL(location, url).href === CAS_HOME_URL;
  } catch {
    return false;
  }
}

function casTickets(cookies) {
  return cookies.filter(cookie => cookie.key === 'CASTGC' && cookie.value && cookie.httpOnly &&
    cookie.domain === new URL(IDENTITY).hostname && cookie.expiryTime() > Date.now());
}

async function verifyCsuCasSession(request, cookies, report) {
  const tickets = casTickets(cookies);
  if (!tickets.length) return false;
  const flow = createCasFlow(request, { report, cachedCookies: tickets });
  const result = await flow.send(BROWSER_LOGIN_URL, { stage: 'cas_verify', followRedirects: false });
  if (isCasLanding(result)) {
    await discardBody(result.response);
    return true;
  }
  const unauthorized = result.response.status === 401;
  if ((result.response.ok || unauthorized) && contentType(result.response) === 'text/html') {
    const page = load(await result.response.text());
    page('script, style, template, [hidden], [aria-hidden="true"]').remove();
    const hasPasswordForm = page('form#pwdFromId').length > 0;
    const tips = page(LOGIN_ERROR_SELECTOR).map((_, node) => page(node).text().trim()).get().filter(Boolean);
    if (EXTRA_VERIFICATION.test(tips.join('\n') || (hasPasswordForm && !unauthorized ? '' : page.root().text()))) {
      throw browserRequired();
    }
    if (hasPasswordForm || unauthorized) return false;
    throw authError('学校未返回预期的 CAS 会话检查结果。');
  }
  if (unauthorized) {
    await discardBody(result.response);
    return false;
  }
  return incompleteLogin(result, false, report);
}

async function loginCsuCas(request, { readCredentials, captcha, report, casSession, reuseCas, rememberCas }) {
  const cachedCookies = reuseCas && casSession?.supported ? casSession.get() : [];
  if (await verifyCsuCasSession(request, cachedCookies, report)) {
    return { local_session: true, session_state: 'verified', reused_session: true };
  }

  const credentials = await readCredentials();
  const flow = createCasFlow(request, { report, captureSession: true });
  const login = await flow.send(BROWSER_LOGIN_URL, { stage: 'login_page', followRedirects: false });
  const { result, rememberRequested } = await submitPassword(flow, login, {
    readCredentials: () => credentials, captcha, report, rememberCas, followRedirects: false,
  });
  if (!isCasLanding(result)) return incompleteLogin(result, true, report);
  await discardBody(result.response);

  const tickets = casTickets(flow.issuedCookies()).map(cookie => {
    const confined = cookie.clone();
    confined.secure = true;
    confined.hostOnly = true;
    return confined;
  });
  if (!await verifyCsuCasSession(request, tickets, report)) {
    throw authError('学校未确认 CAS 会话有效，未保存会话。');
  }
  const cached = casSession?.supported ? casSession.save(tickets) : false;
  report?.({ stage: 'cas_cache', remember_requested: rememberRequested, saved: cached });
  return { local_session: cached, session_state: 'verified', reused_session: false };
}

async function loginWithCsuCas(request, { profileUrl, readCredentials, captcha, report, casSession, reuseCas }) {
  const profileEndpoint = new URL(profileUrl);
  if (profileEndpoint.protocol !== 'https:') throw authError('此平台的资料验证入口必须使用 HTTPS。');
  const cachedCookies = reuseCas && casSession ? casSession.get() : [];
  const credentials = cachedCookies.length ? undefined : await readCredentials();
  const flow = createCasFlow(request, { profileUrl: profileEndpoint, report, cachedCookies, captureSession: Boolean(casSession) });
  const login = await flow.send(profileEndpoint, { stage: 'login_page' });
  function hasProfileResponse({ response, url }) {
    return response.ok && url.origin === profileEndpoint.origin &&
      url.pathname === profileEndpoint.pathname && contentType(response) !== 'text/html';
  }
  async function verifiedSession(response) {
    const profile = object(await jsonBody(response, { required: false }));
    const session = flow.session();
    if (!profile || profile.id == null || profile.user_no == null || !session.cookies.length) throw authError();
    return session;
  }
  if (flow.usedCasSession() && hasProfileResponse(login)) {
    return { session: await verifiedSession(login.response), reused_cas_session: true, cas_session_cached: true };
  }
  const { result, rememberRequested } = await submitPassword(flow, login, {
    readCredentials: credentials ? () => credentials : readCredentials,
    captcha, report, rememberCas: Boolean(casSession), captchaCommand: 'csucli tronclass login',
  });
  if (!hasProfileResponse(result)) return incompleteLogin(result, true, report);
  const session = await verifiedSession(result.response);
  if (!casSession) return { session };
  const candidates = flow.issuedCookies();
  const cached = casSession.save(candidates);
  report?.({
    stage: 'cas_cache', remember_requested: rememberRequested,
    candidate_cookies: candidates.length, saved: cached,
  });
  return { session, reused_cas_session: false, cas_session_cached: cached };
}

module.exports = { loginCsuCas, loginWithCsuCas, verifyCsuCasSession };
