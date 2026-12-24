'use strict';

const { CommandError } = require('../../core/errors');
const { discardBody, jsonBody, requireList, requireObject } = require('../../core/http');
const { LMS } = require('./state');

function apiError(status) {
  if (status === 401 || (status >= 300 && status < 400)) {
    return new CommandError('AUTH_EXPIRED', '畅课会话已失效，请运行 csucli tronclass login。', { exit: 4, status });
  }
  if (status === 403) {
    return new CommandError('ACCESS_DENIED', '当前账号无权访问该资源。', { exit: 4, status });
  }
  if (status === 404) return new CommandError('NOT_FOUND', '未找到该资源。', { exit: 3, status });
  return new CommandError('UPSTREAM_ERROR', `畅课未接受请求（HTTP ${status}）。`, { status });
}

function matchesCookiePath(requestPath, cookiePath) {
  return requestPath === cookiePath || (
    requestPath.startsWith(cookiePath) &&
    (cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/')
  );
}

class TronClassClient {
  constructor(request, session) {
    this.request = request;
    this.session = session;
  }

  sessionHeaders(url) {
    const headers = new Headers({
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    });
    if (url.origin !== LMS) return headers;
    const cookies = this.session.cookies
      .filter(cookie => matchesCookiePath(url.pathname, cookie.path))
      .sort((left, right) => right.path.length - left.path.length);
    if (cookies.length) headers.set('Cookie', cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; '));
    if (this.session.x_session_id) headers.set('X-Session-Id', this.session.x_session_id);
    return headers;
  }

  async send(route, { method = 'GET', params, payload, allow = [] } = {}) {
    const url = new URL(route, LMS);
    if (url.origin !== LMS || url.username || url.password) {
      throw new CommandError('UPSTREAM_DESTINATION', '请求地址不属于 CSU 畅课。');
    }
    for (const [key, value] of Object.entries(params || {})) {
      if (value != null) url.searchParams.set(key, String(value));
    }
    const headers = this.sessionHeaders(url);
    if (payload !== undefined) headers.set('Content-Type', 'application/json');
    const response = await this.request(url, { method, headers, body: JSON.stringify(payload) });
    if (!response.ok && !allow.includes(response.status)) {
      await discardBody(response);
      throw apiError(response.status);
    }
    return response;
  }

  async data(route, { allow = [], params } = {}) {
    const response = await this.send(route, { params, allow });
    if (allow.includes(response.status)) {
      await discardBody(response);
      return null;
    }
    return jsonBody(response);
  }

  async get(route, options) {
    const data = await this.data(route, options);
    return data === null && options?.allow ? null : requireObject(data);
  }

  async write(route, { method = 'POST', payload, expected, data = false } = {}) {
    const response = await this.send(route, { method, payload });
    if (expected && !expected.includes(response.status)) {
      await discardBody(response);
      throw apiError(response.status);
    }
    if (data) return { status: response.status, data: await jsonBody(response) };
    await discardBody(response);
    return { status: response.status };
  }

  async paged(route, key, params) {
    const records = [];
    for (let page = 1; page <= 1000; page += 1) {
      const payload = await this.get(route, { params: { ...params, page, page_size: 100 } });
      records.push(...requireList(payload, key));
      const more = Number.isInteger(payload.pages) ? page < payload.pages : payload.has_more_data === true;
      if (!more) return records;
    }
    throw new CommandError('UPSTREAM_RESPONSE', '畅课分页未在预期范围内结束。');
  }

  async profile() {
    this.profileData ??= await this.get('/api/profile');
    return this.profileData;
  }

  async userId() {
    const { id } = await this.profile();
    const number = Number(id);
    if (!/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(number)) {
      throw new CommandError('UPSTREAM_RESPONSE', '畅课未返回有效的用户 ID。');
    }
    return number;
  }
}

module.exports = { TronClassClient };
