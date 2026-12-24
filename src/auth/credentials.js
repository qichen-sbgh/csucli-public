'use strict';

const { spawnSync } = require('node:child_process');
const { CommandError } = require('../core/errors');

const SERVICE = 'csucli.csu-unified-auth';
const ACCOUNT = 'local-cas';
const ITEM_NOT_FOUND = 44;

function invokeSecurity(args, input) {
  return spawnSync('/usr/bin/security', args, {
    input, encoding: 'utf8', timeout: 30000, maxBuffer: 16384,
  });
}

function createKeychainItem({ service, account, platform = process.platform, invoke = invokeSecurity }) {
  if (![service, account].every(value => typeof value === 'string' && /^[a-z0-9.-]+$/.test(value))) {
    throw new TypeError('Invalid Keychain item identifier');
  }
  const match = ['-s', service, '-a', account];
  const supported = platform === 'darwin';

  function requireKeychain() {
    if (!supported) {
      throw new CommandError('KEYCHAIN_UNAVAILABLE', '本地安全存储目前只支持 macOS 钥匙串。', { exit: 4 });
    }
  }

  function rawRead() {
    const result = invoke(['find-generic-password', ...match, '-w']);
    if (!result.error && result.status === ITEM_NOT_FOUND) return null;
    if (result.error || result.status !== 0) {
      throw new CommandError('KEYCHAIN_READ_FAILED', '无法读取 macOS 钥匙串，请解锁钥匙串并按系统提示授权。', { exit: 4 });
    }
    return result.stdout.trim();
  }

  return {
    supported,
    read() {
      if (!supported) return null;
      return rawRead();
    },
    write(encoded) {
      requireKeychain();
      const hex = Buffer.from(encoded).toString('hex');
      const result = invoke(['-q', '-i'], `add-generic-password -U ${match.join(' ')} -X ${hex}\n`);
      if (result.error || result.status !== 0 || rawRead() !== encoded) {
        throw new CommandError('KEYCHAIN_SAVE_FAILED', '无法确认凭据已保存，请检查 macOS 钥匙串。', { exit: 4 });
      }
    },
    clear() {
      requireKeychain();
      const result = invoke(['delete-generic-password', ...match]);
      if (!result.error && result.status === ITEM_NOT_FOUND) return false;
      if (result.error || result.status !== 0) {
        throw new CommandError('KEYCHAIN_DELETE_FAILED', '无法清除 macOS 钥匙串中的 CSU 凭据。', { exit: 4 });
      }
      return true;
    },
  };
}

function valid(value) {
  return typeof value?.username === 'string' && value.username.trim() !== '' &&
    typeof value?.password === 'string' && value.password !== '';
}

function createCredentialStore(options = {}) {
  const item = createKeychainItem({ ...options, service: SERVICE, account: ACCOUNT });
  return {
    supported: item.supported,
    get() {
      const encoded = item.read();
      if (encoded === null) return null;
      let value;
      if (/^[\w-]+$/.test(encoded)) {
        try {
          value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        } catch {}
      }
      if (!valid(value)) {
        throw new CommandError('KEYCHAIN_INVALID', '钥匙串中的 CSU 凭据格式无效，请运行 csucli auth credentials set。', { exit: 4 });
      }
      return { username: value.username, password: value.password };
    },
    save(credentials) {
      if (!valid(credentials)) throw new CommandError('CREDENTIALS_REQUIRED', '学号和密码不能为空。', { exit: 4 });
      const json = JSON.stringify({ username: credentials.username, password: credentials.password });
      if (Buffer.byteLength(json) > 1024) {
        throw new CommandError('CREDENTIALS_TOO_LONG', '凭据太长，无法保存到本地钥匙串。', { exit: 4 });
      }
      item.write(Buffer.from(json).toString('base64url'));
    },
    clear: item.clear,
  };
}

module.exports = { createCredentialStore, createKeychainItem };
