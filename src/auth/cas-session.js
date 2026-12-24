'use strict';

const { createHash } = require('node:crypto');
const { Cookie, CookieJar } = require('tough-cookie');
const { CommandError } = require('../core/errors');
const { createKeychainItem } = require('./credentials');

const IDENTITY = 'https://ca.csu.edu.cn';
const PASSWORD_PATH = '/authserver/login';
const CAS_LOGIN_URL = `${IDENTITY}${PASSWORD_PATH}`;
const IDENTITY_HOST = new URL(IDENTITY).hostname;
const CACHE_VERSION = 2;
const MAX_ENCODED = 4096;

function cachedIdentityCookies(cookies, now) {
  const jar = new CookieJar();
  for (const cookie of cookies) {
    const parsed = Cookie.fromJSON(cookie);
    if (parsed?.domain === IDENTITY_HOST && parsed.secure && parsed.httpOnly && parsed.value && parsed.validate()) {
      const expires = parsed.expiryTime();
      if (expires <= now) continue;
      if (Number.isFinite(expires)) {
        parsed.expires = new Date(expires);
        parsed.maxAge = null;
      }
      jar.setCookieSync(parsed, CAS_LOGIN_URL, { ignoreError: true });
    }
  }
  return jar.getCookiesSync(CAS_LOGIN_URL);
}

function createCasSessionStore(directory, { now = Date.now, ...options } = {}) {
  const account = createHash('sha256').update(directory).digest('hex');
  const item = createKeychainItem({ ...options, service: 'csucli.csu-cas-session', account });
  return {
    supported: item.supported,
    get() {
      const encoded = item.read();
      if (encoded === null) return [];
      try {
        if (encoded.length > MAX_ENCODED || !/^[\w-]+$/.test(encoded)) throw new Error();
        const value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (![1, CACHE_VERSION].includes(value.schema_version) || !Array.isArray(value.cookies)) {
          throw new Error();
        }
        return cachedIdentityCookies(value.cookies, now());
      } catch {
        throw new CommandError('CAS_CACHE_INVALID', '本地 CAS 会话无法读取，请运行 csucli auth cas clear 清除它。', { exit: 4 });
      }
    },
    save(cookies) {
      const selected = cachedIdentityCookies(cookies, now());
      if (!selected.length) {
        item.clear();
        return false;
      }
      const payload = { schema_version: CACHE_VERSION, cookies: selected };
      const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
      if (encoded.length > MAX_ENCODED) {
        throw new CommandError('CAS_CACHE_TOO_LARGE', 'CAS 会话超出本地安全存储上限。', { exit: 4 });
      }
      item.write(encoded);
      return true;
    },
    clear: item.clear,
  };
}

module.exports = { CAS_LOGIN_URL, IDENTITY, PASSWORD_PATH, createCasSessionStore };
