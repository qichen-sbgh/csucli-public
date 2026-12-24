'use strict';

const { CookieJar } = require('tough-cookie');
const { CommandError } = require('../core/errors');
const { discardBody } = require('../core/http');
const { CAS_LOGIN_URL, IDENTITY, PASSWORD_PATH } = require('./cas-session');

const BROKER = 'https://cas.csu.edu.cn';
const LEGACY_IDENTITY = 'http://ca.csu.edu.cn';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function contentType(response) {
  return (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
}

function classifySite(url, serviceOrigin, legacyServiceOrigin) {
  if (url.origin === IDENTITY) return 'identity';
  if (url.origin === BROKER) return 'broker';
  if (url.origin === serviceOrigin) return 'platform';
  if (url.origin === LEGACY_IDENTITY) return 'legacy_identity';
  if (url.origin === legacyServiceOrigin) return 'legacy_platform';
  if (url.hostname === 'csu.edu.cn' || url.hostname.endsWith('.csu.edu.cn')) return 'other_csu';
  return 'unrecognized';
}

function classifyBody(response) {
  const type = contentType(response);
  if (type === 'text/html') return 'html';
  if (type === 'text/plain') return 'text';
  if (type === 'application/json' || type.endsWith('+json')) return 'json';
  if (type.startsWith('image/')) return 'image';
  return 'other';
}

function blocked(message) {
  return new CommandError('CAS_DESTINATION_BLOCKED', message, { exit: 4, actionUrl: CAS_LOGIN_URL });
}

function createCasFlow(request, { profileUrl, report, cachedCookies = [], captureSession } = {}) {
  const jar = new CookieJar();
  const identityJar = new CookieJar();
  const issuedCookies = captureSession ? new CookieJar() : null;
  for (const cookie of cachedCookies) identityJar.setCookieSync(cookie, CAS_LOGIN_URL);
  const serviceOrigin = profileUrl?.origin;
  const legacyService = profileUrl && new URL(profileUrl);
  if (legacyService) legacyService.protocol = 'http:';
  const legacyOrigin = legacyService?.origin;
  const origins = new Set(profileUrl ? [serviceOrigin, IDENTITY, BROKER] : [IDENTITY]);
  const site = url => classifySite(url, serviceOrigin, legacyOrigin);
  let sessionId;
  let usedCasSession = false;

  async function send(initial, options = {}) {
    let url = new URL(initial);
    let method = options.method || 'GET';
    let body = options.body;
    const canFinish = profileUrl && (options.stage === 'password_submit' ||
      (options.stage === 'login_page' && cachedCookies.length > 0));
    for (let hop = 0; hop <= 12; hop += 1) {
      if (
        !origins.has(url.origin) || url.username || url.password ||
        (method !== 'GET' && (method !== 'POST' || url.origin !== IDENTITY || url.pathname !== PASSWORD_PATH))
      ) {
        throw blocked('认证请求偏离了预期的 CSU 登录链路，已停止。');
      }
      const headers = new Headers({ 'Accept-Language': 'zh-CN,zh;q=0.9', ...(hop === 0 && options.headers) });
      const identityRequest = url.origin === IDENTITY;
      const requestJar = identityRequest ? identityJar : jar;
      const cookies = requestJar.getCookieStringSync(url.href);
      if (identityRequest && url.pathname === PASSWORD_PATH && cookies &&
          method === 'GET' && options.stage === 'login_page' && cachedCookies.length > 0) {
        usedCasSession = true;
      }
      if (cookies) headers.set('Cookie', cookies);
      const response = await request(url, { method, body, headers });
      for (const line of response.headers.getSetCookie()) {
        requestJar.setCookieSync(line, url.href, { ignoreError: true });
        if (identityRequest && options.stage === 'password_submit') {
          issuedCookies?.setCookieSync(line, url.href, { ignoreError: true });
        }
      }
      if (url.origin === serviceOrigin && response.headers.has('x-session-id')) {
        sessionId = response.headers.get('x-session-id');
      }
      const isRedirect = REDIRECTS.has(response.status);
      const location = isRedirect ? response.headers.get('location') : null;
      let next;
      if (location) {
        try {
          next = new URL(location, url);
        } catch {}
      }
      report?.({
        stage: options.stage,
        site: site(url),
        method,
        status: response.status,
        response: classifyBody(response),
        ...(isRedirect && { redirect: next ? site(next) : 'invalid' }),
      });
      if (!isRedirect || options.followRedirects === false) return { response, url };
      await discardBody(response);
      if (!next) throw new CommandError('AUTH_FAILED', '认证重定向未提供有效地址。', { exit: 4 });
      const previous = url;
      url = next;
      if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      if (method === 'POST') throw blocked('认证请求不能重定向密码表单。');
      if (canFinish && previous.origin === serviceOrigin &&
          previous.pathname === profileUrl.pathname && previous.searchParams.has('ticket') &&
          !url.username && !url.password && [serviceOrigin, legacyOrigin].includes(url.origin)) {
        return send(profileUrl, { stage: 'profile_verify', followRedirects: false });
      }
      if (method === 'GET' && previous.origin === BROKER && !url.username && !url.password) {
        const legacyLogin = url.origin === LEGACY_IDENTITY && url.pathname === PASSWORD_PATH;
        const legacyCallback = canFinish &&
          url.origin === legacyOrigin && url.pathname === profileUrl.pathname;
        if (legacyLogin || legacyCallback) url.protocol = 'https:';
      }
    }
    throw new CommandError('AUTH_FAILED', '认证重定向次数超过限制。', { exit: 4 });
  }

  function session() {
    const host = profileUrl.hostname;
    return {
      schema_version: 1,
      base_url: serviceOrigin,
      x_session_id: sessionId || null,
      cookies: jar.getCookiesSync(profileUrl.href)
        .filter(cookie => cookie.domain === host)
        .map(cookie => ({ name: cookie.key, value: cookie.value, domain: host, path: cookie.path })),
    };
  }

  return {
    send, session, usedCasSession: () => usedCasSession,
    issuedCookies: () => issuedCookies?.getCookiesSync(CAS_LOGIN_URL) ?? [],
  };
}

module.exports = { BROKER, contentType, createCasFlow };
