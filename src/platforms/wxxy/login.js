'use strict';

const { load } = require('cheerio');
const { CommandError } = require('../../core/errors');
const { discardBody } = require('../../core/http');
const { createCasFlow, contentType } = require('../../auth/cas-flow');
const { encryptPassword, loginForm } = require('../../auth/cas-form');
const { CAS_LOGIN_URL, IDENTITY, PASSWORD_PATH } = require('../../auth/cas-session');
const { BASE_URL } = require('./session');

const AUTH_ERROR = { exit: 4, actionUrl: CAS_LOGIN_URL };
const START_PATH = '/uc/wap/login?redirect=' + encodeURIComponent(`${BASE_URL}/site/csuPage/txl`);
const START_URL = new URL(START_PATH, BASE_URL);
const EXTRA_VERIFICATION = /(?:新设备(?:登录|验证)|设备验证|手机验证|短信验证|二次认证|多因素认证|multi.factor authentication|verify your (?:phone|device))/i;
const CREDENTIALS_REJECTED = /(?:用户名|账号|帐号|学号|工号)\s*(?:或|与|和|\/)\s*密码\s*(?:错误|不正确|有误)|(?:invalid|incorrect) (?:username or password|credentials)/i;
const CAPTCHA_REJECTED = /(?:验证码\s*(?:输入|校验)?\s*(?:错误|有误|不正确|无效|过期|已过期|失败)|(?:invalid|incorrect|expired)\s+(?:image\s+)?captcha|captcha\s+(?:is\s+)?(?:invalid|incorrect|expired))/i;
const LOGIN_FLOW_EXPIRED = /(?:(?:会话|登录页面|认证流程)\s*(?:已(?:经)?)?(?:过期|失效|超时)|(?:login|authentication) (?:flow|session) (?:has )?expired)/i;
const ERROR_SELECTORS = '[id="formErrorTip"], [id="showErrorTip"], [id="showWarnTip"], [id="captchaErrorTip"], [id="pwdErrorTip"], [role="alert"]';

function browserRequired() {
  return new CommandError(
    'AUTH_BROWSER_REQUIRED',
    '请在浏览器打开中南大学统一身份认证，按学校提示完成手机验证或其他步骤；网页会话不会自动导入 CLI。',
    AUTH_ERROR,
  );
}

async function loginWxxy(request, {
  readCredentials, captcha, report, verify,
  command = 'csucli txl login',
} = {}) {
  if (typeof readCredentials !== 'function') throw new TypeError('readCredentials is required');
  const flow = createCasFlow(request, { profileUrl: START_URL, report });
  const login = await flow.send(START_URL, { stage: 'login_page' });
  if (!login.response.ok || login.url.origin !== IDENTITY || login.url.pathname !== PASSWORD_PATH ||
      contentType(login.response) !== 'text/html') {
    await discardBody(login.response);
    throw new CommandError('AUTH_FAILED', '学校统一身份认证未返回登录页。', AUTH_ERROR);
  }
  const document = load(await login.response.text());
  if (!document('form#pwdFromId').length) {
    const pageText = document('body').text();
    if (EXTRA_VERIFICATION.test(pageText)) throw browserRequired();
  }
  const { action, fields, salt } = loginForm(document, login.url, false);
  const { username, password } = await readCredentials();
  const referer = new URL(login.url);
  referer.hash = '';

  const checkUrl = new URL('/authserver/checkNeedCaptcha.htl', IDENTITY);
  checkUrl.searchParams.set('username', username);
  checkUrl.searchParams.set('_', String(Date.now()));
  const check = await flow.send(checkUrl, {
    stage: 'captcha_check',
    followRedirects: false,
    headers: { Referer: referer.href, 'X-Requested-With': 'XMLHttpRequest' },
  });
  let needsCaptcha = false;
  const checkType = contentType(check.response);
  if (check.response.ok && (['text/plain', 'application/json'].includes(checkType) || checkType.endsWith('+json'))) {
    const data = await check.response.json().catch(() => null);
    if (typeof data?.isNeed === 'boolean') needsCaptcha = data.isNeed;
  } else {
    await discardBody(check.response);
  }
  if (needsCaptcha) {
    if (!captcha) {
      throw new CommandError(
        'CAPTCHA_REQUIRED',
        `学校要求本人识别图片验证码。请在交互终端运行 ${command}（不要加 --json）。`,
        AUTH_ERROR,
      );
    }
    const imageUrl = new URL(`/authserver/getCaptcha.htl?${Date.now()}`, IDENTITY);
    const image = await flow.send(imageUrl, {
      stage: 'captcha_image',
      followRedirects: false,
      headers: { Referer: referer.href },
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
  const result = await flow.send(action, {
    method: 'POST',
    body: fields,
    stage: 'password_submit',
    headers: { Origin: IDENTITY, Referer: referer.href },
  });
  if (result.url.origin === IDENTITY && result.url.pathname === PASSWORD_PATH) {
    let failureText = '';
    if (contentType(result.response) === 'text/html') {
      const page = load(await result.response.text());
      page('script, style, template, [hidden], [aria-hidden="true"]').remove();
      const tips = page(ERROR_SELECTORS).map((_, node) => page(node).text().trim()).get().filter(Boolean);
      failureText = tips.length ? tips.join('\n') : page.root().text();
    } else {
      await discardBody(result.response);
    }
    if (EXTRA_VERIFICATION.test(failureText)) throw browserRequired();
    if (CAPTCHA_REJECTED.test(failureText)) {
      throw new CommandError('CAS_CAPTCHA_REJECTED', '学校提示验证码错误或过期。请重新登录并查看本次新生成的图片。', AUTH_ERROR);
    }
    if (LOGIN_FLOW_EXPIRED.test(failureText)) {
      throw new CommandError('CAS_LOGIN_FLOW_EXPIRED', '学校提示本次登录会话已失效。请在需要时重新发起登录。', AUTH_ERROR);
    }
    if (CREDENTIALS_REJECTED.test(failureText)) {
      throw new CommandError('AUTH_CREDENTIALS_REJECTED', '学校明确拒绝了账号或密码。', AUTH_ERROR);
    }
    throw new CommandError('AUTH_FAILED', '学校未确认登录成功。可在中南大学统一身份认证页面检查账号和登录要求。', AUTH_ERROR);
  }
  if (!result.response.ok || result.url.origin !== BASE_URL) {
    await discardBody(result.response);
    throw new CommandError('AUTH_FAILED', '学工号平台未确认登录成功，未保存会话。', AUTH_ERROR);
  }
  await discardBody(result.response);
  const session = flow.session();
  if (!session.cookies.some(cookie => cookie.name === 'eai-sess' && cookie.value)) {
    throw new CommandError('AUTH_FAILED', '学工号平台未返回登录会话，未保存状态。', AUTH_ERROR);
  }
  if (verify) {
    try {
      await verify(session);
    } catch {
      throw new CommandError('AUTH_FAILED', '学工号会话验证失败，未保存登录状态。', AUTH_ERROR);
    }
  }
  return { session };
}

module.exports = { loginWxxy };
