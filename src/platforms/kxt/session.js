'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CommandError } = require('../../core/errors');
const { readJson, removeFile, writeJson } = require('../../core/storage');

function sessionFields(value) {
  const orgaId = typeof value?.orgaId === 'number' && Number.isSafeInteger(value.orgaId)
    ? String(value.orgaId) : value?.orgaId;
  const userSerial = value?.userSerial;
  const token = value?.token;
  if (typeof orgaId !== 'string' || !/^\d{1,16}$/.test(orgaId) ||
      typeof userSerial !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(userSerial) ||
      typeof token !== 'string' || !/^[\x21-\x7E]{1,4096}$/.test(token)) return null;
  return { orgaId, userSerial, token };
}

function sameAccount(left, right) {
  return left.orgaId === right.orgaId && left.userSerial === right.userSerial;
}

function sessionStore(directory) {
  const folder = path.join(directory, 'sessions');
  const file = path.join(folder, 'kxt.json');
  const lock = path.join(folder, 'kxt.lock');
  const label = '酷学途会话';

  async function exclusive(update) {
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') {
        throw new CommandError('KXT_SESSION_BUSY', '另一个酷学途命令正在更新会话，请稍后再试。');
      }
      throw new CommandError('STATE_WRITE_FAILED', '无法锁定酷学途会话。');
    }
    try {
      return await update();
    } finally {
      fs.rmdirSync(lock);
    }
  }

  return {
    load() {
      const value = readJson(file, label);
      if (value === undefined) return null;
      const session = sessionFields(value);
      if (value?.schema_version !== 1 || !session) {
        throw new CommandError('KXT_SESSION_INVALID', '本地酷学途会话无效，请用 csucli kxt session clear 清除。', { exit: 4 });
      }
      return session;
    },
    save(session) {
      writeJson(file, { schema_version: 1, ...session }, label);
    },
    clear: () => exclusive(() => ({ removed: removeFile(file, label) })),
    exclusive,
  };
}

module.exports = { sameAccount, sessionFields, sessionStore };
