'use strict';

const path = require('node:path');
const { CommandError, object } = require('../../core/errors');
const { readJson, removeFile, writeJson } = require('../../core/storage');

const BASE_URL = 'https://znu-hip.csu.edu.cn';
const TENANT_CODE = 'S10352';
const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{16,4096}$/;
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function checkedSession(session) {
  if (!object(session) || session.schema_version !== 1 || session.base_url !== BASE_URL ||
      session.tenant_code !== TENANT_CODE ||
      typeof session.token !== 'string' || !TOKEN_PATTERN.test(session.token) ||
      typeof session.user_id !== 'string' || !USER_ID_PATTERN.test(session.user_id)) {
    throw new CommandError('SESSION_INVALID', '水电平台会话无效，请重新登录。', { exit: 4 });
  }
  return session;
}

function createState(directory) {
  const sessionFile = path.join(directory, 'sessions', 'utility.json');
  return {
    sessionFile,
    session() {
      const payload = readJson(sessionFile, '水电平台会话');
      return payload === undefined ? null : checkedSession(payload);
    },
    saveSession(session) {
      writeJson(sessionFile, checkedSession(session), '水电平台会话');
    },
    deleteSession: () => removeFile(sessionFile, '水电平台会话'),
  };
}

module.exports = { BASE_URL, TENANT_CODE, checkedSession, createState };
