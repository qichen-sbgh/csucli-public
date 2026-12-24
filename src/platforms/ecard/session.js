'use strict';

const path = require('node:path');
const { CommandError, object } = require('../../core/errors');
const { readJson, removeFile, writeJson } = require('../../core/storage');

const BASE_URL = 'https://ecard.csu.edu.cn';
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{32,4096}$/;

function checkedSession(session) {
  if (!object(session) || session.base_url !== BASE_URL || session.schema_version !== 1 ||
      typeof session.token !== 'string' || !TOKEN_PATTERN.test(session.token)) {
    throw new CommandError('SESSION_INVALID', '校园卡会话无效，请重新登录。', { exit: 4 });
  }
  return session;
}

function createState(directory) {
  const sessionFile = path.join(directory, 'sessions', 'ecard.json');
  return {
    sessionFile,
    session() {
      const payload = readJson(sessionFile, '校园卡会话');
      return payload === undefined ? null : checkedSession(payload);
    },
    saveSession(session) {
      writeJson(sessionFile, checkedSession(session), '校园卡会话');
    },
    deleteSession: () => removeFile(sessionFile, '校园卡会话'),
  };
}

module.exports = { BASE_URL, createState };
