'use strict';

const { CommandError, object } = require('../../core/errors');
const { discardBody, jsonBody } = require('../../core/http');
const { UtilityClient } = require('./client');
const { BASE_URL, TENANT_CODE } = require('./session');

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const CODE_PATTERN = /^[A-Za-z0-9._~-]{4,512}$/;

function authFailed(message) {
  return new CommandError('AUTH_FAILED', message, { exit: 4 });
}

function parseWechatCode(input) {
  let text = String(input ?? '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  if (!text) throw authFailed('未收到微信授权结果，请重新运行 csucli utility login。');
  let value = text;
  if (/^https?:\/\//i.test(text)) {
    let parsed;
    try {
      parsed = new URL(text);
    } catch {
      throw authFailed('粘贴的微信回调链接无效，请重新复制完整链接。');
    }
    value = parsed.searchParams.get('code') || '';
  } else if (text.includes('=')) {
    const params = new URLSearchParams(text.replace(/^\?/, ''));
    value = params.get('code') || '';
  }
  if (!CODE_PATTERN.test(value)) {
    throw authFailed('未找到有效的微信授权 code，请重新复制回调链接或粘贴 code。');
  }
  return value;
}

async function wechatAuthorizationUrl(request, report) {
  const url = new URL('/api/wechat/auth', BASE_URL);
  url.searchParams.set('tenantCode', TENANT_CODE);
  url.searchParams.set('frontUrl', `${BASE_URL}/`);
  report?.({ stage: 'wechat_auth_url', site: 'znu-hip', method: 'GET' });
  const response = await request(url, {
    method: 'GET',
    headers: new Headers({ Accept: 'text/html' }),
  });
  await discardBody(response);
  const location = response.headers.get('location');
  if (!REDIRECTS.has(response.status) || !location) {
    throw new CommandError('AUTH_FAILED', '水电平台未返回微信授权地址，请稍后重试。', { exit: 4 });
  }
  let target;
  try {
    target = new URL(location, BASE_URL);
  } catch {
    throw new CommandError('AUTH_FAILED', '水电平台返回的微信授权地址无效。', { exit: 4 });
  }
  if (target.origin !== 'https://open.weixin.qq.com' || target.pathname !== '/connect/oauth2/authorize') {
    throw new CommandError('UPSTREAM_DESTINATION', '水电平台返回了非预期的微信授权地址。');
  }
  return target.toString();
}

async function exchangeOpenid(request, code, report) {
  const url = new URL('/api/wechat/openid', BASE_URL);
  url.searchParams.set('code', code);
  url.searchParams.set('tenantCode', TENANT_CODE);
  report?.({ stage: 'wechat_code_exchange', site: 'znu-hip', method: 'GET' });
  const response = await request(url, {
    method: 'GET',
    headers: new Headers({ tenantCode: TENANT_CODE, Accept: 'application/json' }),
  });
  if (!response.ok) {
    await discardBody(response);
    throw authFailed('水电平台未接受微信授权，请重新扫码。');
  }
  const payload = await jsonBody(response);
  if (!object(payload)) throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的微信授权结果。');
  const resultCode = Number(payload.code);
  if (resultCode === 400) {
    throw authFailed('微信授权码无效或已过期，请重新运行 csucli utility login。');
  }
  if (resultCode !== 200 || !object(payload.data) || typeof payload.data.openid !== 'string' || !payload.data.openid) {
    throw authFailed('水电平台微信授权失败，请重新扫码。');
  }
  return payload.data.openid;
}

async function postVcard(request, path, openid, failureMessage) {
  const response = await request(new URL(path, BASE_URL), {
    method: 'POST',
    headers: new Headers({
      tenantCode: TENANT_CODE,
      userCode: openid,
      Accept: 'application/json',
    }),
    body: '',
  });
  if (!response.ok) {
    await discardBody(response);
    throw authFailed(failureMessage);
  }
  const payload = await jsonBody(response);
  if (!object(payload) || Number(payload.code) !== 200) {
    throw authFailed(failureMessage);
  }
  return payload.data;
}

async function mobileLoginToken(request, saasToken, now) {
  const url = new URL('/usc_service/openApi/goliveplus/mobileLogin', BASE_URL);
  url.searchParams.set('saas_wap_token', saasToken);
  url.searchParams.set('tenantCode', TENANT_CODE);
  url.searchParams.set('point_url', `${BASE_URL}/saas_wap/`);
  url.searchParams.set('time', String(now().getTime()));
  const response = await request(url, {
    method: 'GET',
    headers: new Headers({ tenantCode: TENANT_CODE, Accept: 'text/html' }),
  });
  await discardBody(response);
  const location = response.headers.get('location');
  if (!REDIRECTS.has(response.status) || !location) {
    throw new CommandError('AUTH_FAILED', '水电平台登录入口未返回会话跳转，请重新登录。', { exit: 4 });
  }
  let target;
  try {
    target = new URL(location, BASE_URL);
  } catch {
    throw new CommandError('AUTH_FAILED', '水电平台返回的会话跳转无效。', { exit: 4 });
  }
  if (target.origin !== BASE_URL || !target.pathname.startsWith('/usc_web/')) {
    throw new CommandError('UPSTREAM_DESTINATION', '水电平台返回了非预期的会话跳转地址。');
  }
  const token = target.searchParams.get('token') || '';
  if (!/^[A-Za-z0-9._~-]{16,4096}$/.test(token)) {
    throw new CommandError('AUTH_FAILED', '水电平台未签发有效会话，请重新登录。', { exit: 4 });
  }
  return token;
}

async function loginUtility(request, {
  interactive = false,
  presentAuthorization,
  ask,
  report,
  now = () => new Date(),
} = {}) {
  if (!interactive || typeof presentAuthorization !== 'function' || typeof ask !== 'function') {
    throw new CommandError(
      'INTERACTIVE_REQUIRED',
      '水电平台登录需要微信扫码授权，请在交互终端运行 csucli utility login，不要使用 --json。',
      { exit: 2 },
    );
  }
  const authUrl = await wechatAuthorizationUrl(request, report);
  await presentAuthorization(authUrl);
  const input = await ask('授权后的回调链接或 code（输入不回显）：');
  const format = /^https?:\/\//i.test(String(input ?? '').trim()) ? 'url' : 'code';
  const code = parseWechatCode(input);
  report?.({ stage: 'wechat_callback', site: 'znu-hip', format });
  const openid = await exchangeOpenid(request, code, report);
  report?.({ stage: 'vcard_user_info', site: 'znu-hip', method: 'POST' });
  const userInfo = await postVcard(
    request,
    '/api/wap/vcard/user-info',
    openid,
    '水电平台一码通用户信息校验失败，请重新登录。',
  );
  if (!object(userInfo)) {
    throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的一码通用户信息。');
  }
  report?.({ stage: 'vcard_authorize', site: 'znu-hip', method: 'POST' });
  const authorizeData = await postVcard(
    request,
    '/api/wap/vcard/user-authorize',
    openid,
    '水电平台一码通授权失败，请重新登录。',
  );
  const saasToken = object(authorizeData) && typeof authorizeData.saas_wap_token === 'string'
    ? authorizeData.saas_wap_token
    : '';
  if (!saasToken) {
    throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回一码通会话令牌。');
  }
  report?.({ stage: 'service_token', site: 'znu-hip', method: 'GET' });
  const token = await mobileLoginToken(request, saasToken, now);
  report?.({ stage: 'verify_session', site: 'znu-hip', method: 'GET' });
  const profile = await new UtilityClient(request, {
    schema_version: 1,
    base_url: BASE_URL,
    tenant_code: TENANT_CODE,
    token,
    user_id: 'pending',
  }).getInfo();
  return {
    session: {
      schema_version: 1,
      base_url: BASE_URL,
      tenant_code: TENANT_CODE,
      token,
      user_id: profile.user_id,
    },
  };
}

module.exports = { loginUtility, parseWechatCode };
