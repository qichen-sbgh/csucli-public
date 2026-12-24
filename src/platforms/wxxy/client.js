'use strict';

const { CommandError, object } = require('../../core/errors');
const { discardBody } = require('../../core/http');
const { BASE_URL } = require('./session');

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function cleanText(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
}

function authExpired() {
  return new CommandError('AUTH_EXPIRED', '学工号会话已失效，请运行 csucli txl login 或 csucli news login。', { exit: 4 });
}

class WxxyClient {
  constructor(request, session, { errorCode = 'WXXY_ERROR' } = {}) {
    this.request = request;
    this.session = session;
    this.errorCode = errorCode;
  }

  headers() {
    return new Headers({
      Cookie: this.session.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; '),
      Accept: 'application/json, text/javascript, */*',
      'X-Requested-With': 'XMLHttpRequest',
    });
  }

  async send(path, { method = 'GET', form } = {}) {
    const url = new URL(path, BASE_URL);
    if (url.origin !== BASE_URL || url.username || url.password) {
      throw new CommandError('UPSTREAM_DESTINATION', '请求地址不属于中南大学学工号。');
    }
    const headers = this.headers();
    let body;
    if (form !== undefined) {
      method = 'POST';
      headers.set('Content-Type', 'application/x-www-form-urlencoded; charset=UTF-8');
      body = new URLSearchParams(form).toString();
    }
    const response = await this.request(url, { method, headers, body });
    if (REDIRECTS.has(response.status)) {
      await discardBody(response);
      throw authExpired();
    }
    if (response.status === 401 || response.status === 403) {
      await discardBody(response);
      throw authExpired();
    }
    if (response.status === 429) {
      await discardBody(response);
      throw new CommandError('RATE_LIMITED', '学工号请求过于频繁，请稍后再试。', { status: 429 });
    }
    if (!response.ok) {
      await discardBody(response);
      throw new CommandError('UPSTREAM_ERROR', `学工号服务返回错误（HTTP ${response.status}）。`, { status: response.status });
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new CommandError('UPSTREAM_RESPONSE', '学工号服务未返回预期的 JSON。');
    }
    if (!object(payload)) throw new CommandError('UPSTREAM_RESPONSE', '学工号服务未返回预期的数据。');
    const code = Number(payload.e);
    if (code === 10013) throw authExpired();
    if (code !== 0) {
      throw new CommandError(this.errorCode, cleanText(payload.m) || '学工号服务未接受请求。');
    }
    return object(payload.d) ? payload.d : {};
  }
}

module.exports = { WxxyClient, cleanText, authExpired };
