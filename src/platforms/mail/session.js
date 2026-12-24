'use strict';

const path = require('node:path');
const { CommandError, object } = require('../../core/errors');
const { readJson, removeFile, writeJson } = require('../../core/storage');

const MAIL_ORIGIN = 'https://mail.csu.edu.cn';
const MAIL_HOST = 'mail.csu.edu.cn';
const COOKIE_NAME = /^[!#$%&'*+.^_`|~\w-]+$/;
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

function validCookie(cookie) {
  return object(cookie) && typeof cookie.name === 'string' && COOKIE_NAME.test(cookie.name) &&
    typeof cookie.value === 'string' && COOKIE_VALUE.test(cookie.value) &&
    [MAIL_HOST, `.${MAIL_HOST}`].includes(cookie.domain) &&
    typeof cookie.path === 'string' && cookie.path.startsWith('/') &&
    !/[\x00-\x20;\x7f]/.test(cookie.path);
}

function checkedSession(session) {
  if (!object(session) || session.base_url !== MAIL_ORIGIN || session.schema_version !== 1 ||
      !Array.isArray(session.cookies) || !session.cookies.length || !session.cookies.every(validCookie) ||
      !session.cookies.some(cookie => cookie.name === 'Coremail.sid' && cookie.value)) {
    throw new CommandError('SESSION_INVALID', '邮箱会话无效，请重新登录。', { exit: 4 });
  }
  return session;
}

function createState(directory) {
  const sessionFile = path.join(directory, 'sessions', 'mail.json');
  return {
    sessionFile,
    session() {
      const payload = readJson(sessionFile, '邮箱会话');
      return payload === undefined ? null : checkedSession(payload);
    },
    saveSession(session) {
      writeJson(sessionFile, checkedSession(session), '邮箱会话');
    },
    deleteSession: () => removeFile(sessionFile, '邮箱会话'),
  };
}

module.exports = { MAIL_HOST, MAIL_ORIGIN, createState };
