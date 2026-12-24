'use strict';

const path = require('node:path');
const { CommandError, object } = require('../../core/errors');
const { readJson, removeFile, writeJson } = require('../../core/storage');

const LIBZW_BASE = 'https://libzw.csu.edu.cn';
const OPAC_BASE = 'https://opac.lib.csu.edu.cn';
const OPAC_HOST = 'opac.lib.csu.edu.cn';
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{16,8192}$/;
const COOKIE_NAME = /^[!#$%&'*+.^_`|~\w-]+$/;
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

function validCookie(cookie) {
  return object(cookie) && typeof cookie.name === 'string' && COOKIE_NAME.test(cookie.name) &&
    typeof cookie.value === 'string' && COOKIE_VALUE.test(cookie.value) &&
    [OPAC_HOST, `.${OPAC_HOST}`].includes(cookie.domain) &&
    typeof cookie.path === 'string' && cookie.path.startsWith('/') &&
    !/[\x00-\x20;\x7f]/.test(cookie.path);
}

function checkedSession(session) {
  const libzw = object(session) && object(session.libzw);
  const opac = object(session) && object(session.opac);
  const valid = libzw && typeof libzw.token === 'string' && TOKEN_PATTERN.test(libzw.token) &&
    opac && typeof opac.jwt === 'string' && TOKEN_PATTERN.test(opac.jwt) &&
    typeof opac.jwt_header === 'string' && /^[A-Za-z0-9_-]{2,40}$/.test(opac.jwt_header) &&
    typeof opac.group_code === 'string' && /^[A-Za-z0-9]+$/.test(opac.group_code) &&
    Array.isArray(opac.cookies) && opac.cookies.length > 0 && opac.cookies.every(validCookie);
  if (!object(session) || session.schema_version !== 1 || !valid) {
    throw new CommandError('SESSION_INVALID', '图书馆会话无效，请重新登录。', { exit: 4 });
  }
  return session;
}

function createState(directory) {
  const sessionFile = path.join(directory, 'sessions', 'library.json');
  return {
    sessionFile,
    session() {
      const payload = readJson(sessionFile, '图书馆会话');
      return payload === undefined ? null : checkedSession(payload);
    },
    saveSession(session) {
      writeJson(sessionFile, checkedSession(session), '图书馆会话');
    },
    deleteSession: () => removeFile(sessionFile, '图书馆会话'),
  };
}

module.exports = { LIBZW_BASE, OPAC_BASE, OPAC_HOST, createState };
