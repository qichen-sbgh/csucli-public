'use strict';

const path = require('node:path');
const { CommandError, object } = require('../../core/errors');
const { readJson, removeFile, writeJson } = require('../../core/storage');

const BASE_URL = 'https://wxxy.csu.edu.cn';
const HOST = 'wxxy.csu.edu.cn';
const COOKIE_NAME = /^[!#$%&'*+.^_`|~\w-]+$/;
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

function validCookie(cookie) {
  return object(cookie) && typeof cookie.name === 'string' && COOKIE_NAME.test(cookie.name) &&
    typeof cookie.value === 'string' && COOKIE_VALUE.test(cookie.value) &&
    [HOST, `.${HOST}`].includes(cookie.domain) &&
    typeof cookie.path === 'string' && cookie.path.startsWith('/') &&
    !/[\x00-\x20;\x7f]/.test(cookie.path);
}

function checkedSession(session) {
  if (!object(session) || session.base_url !== BASE_URL || session.schema_version !== 1 ||
      !Array.isArray(session.cookies) || !session.cookies.length || !session.cookies.every(validCookie) ||
      !session.cookies.some(cookie => cookie.name === 'eai-sess' && cookie.value)) {
    throw new CommandError('SESSION_INVALID', '学工号会话无效，请重新登录。', { exit: 4 });
  }
  return session;
}

function createState(directory) {
  const sessionFile = path.join(directory, 'sessions', 'wxxy.json');
  const legacySessionFile = path.join(directory, 'sessions', 'txl.json');
  return {
    sessionFile,
    legacySessionFile,
    session() {
      const primary = readJson(sessionFile, '学工号会话');
      if (primary !== undefined) return checkedSession(primary);
      const legacy = readJson(legacySessionFile, '学工号会话');
      return legacy === undefined ? null : checkedSession(legacy);
    },
    saveSession(session) {
      writeJson(sessionFile, checkedSession(session), '学工号会话');
      try {
        removeFile(legacySessionFile, '学工号会话');
      } catch {}
    },
    deleteSession() {
      const primary = removeFile(sessionFile, '学工号会话');
      const legacy = removeFile(legacySessionFile, '学工号会话');
      return primary || legacy;
    },
  };
}

module.exports = { BASE_URL, HOST, createState, checkedSession, validCookie };
