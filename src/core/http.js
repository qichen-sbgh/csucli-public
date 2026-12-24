'use strict';

const { CommandError, object } = require('./errors');

function createTransport(fetchImpl) {
  return async (url, options = {}) => {
    const { timeout = 30000, ...request } = options;
    try {
      return await fetchImpl(url, {
        ...request,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new CommandError('NETWORK_ERROR', '网络请求失败或超时，请核对服务状态。');
    }
  };
}

async function jsonBody(response, { required = true } = {}) {
  if (!/\b(?:application\/json|[\w.+-]+\/[\w.+-]+\+json)\b/i.test(response.headers.get('content-type') || '')) {
    if (!required) return undefined;
    throw new CommandError('UPSTREAM_RESPONSE', '服务端未返回预期的 JSON。');
  }
  try {
    return await response.json();
  } catch {
    throw new CommandError('UPSTREAM_RESPONSE', '无法解析服务端响应。');
  }
}

function requireObject(payload) {
  if (!object(payload)) throw new CommandError('UPSTREAM_RESPONSE', '服务端未返回预期的数据对象。');
  return payload;
}

function requireList(payload, key) {
  const list = requireObject(payload)[key];
  if (!Array.isArray(list)) {
    throw new CommandError('UPSTREAM_RESPONSE', '服务端未返回预期的列表。');
  }
  return list.filter(object);
}

async function discardBody(response) {
  try {
    await response.body?.cancel();
  } catch {}
}

module.exports = { createTransport, discardBody, jsonBody, requireList, requireObject };
