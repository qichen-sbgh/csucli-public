'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { CommandError, invalid, object } = require('../../core/errors');
const { readJson, removeFile, writeJson } = require('../../core/storage');

const LMS = 'https://lms.csu.edu.cn';
const LMS_HOST = new URL(LMS).hostname;
const COOKIE_NAME = /^[!#$%&'*+.^_`|~\w-]+$/;
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;
const SESSION_HEADER = /^[\x21-\x7e]+$/;
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function trustedBase(value) {
  if (value !== LMS && value !== `${LMS}/`) {
    throw invalid(`当前只允许 CSU 畅课地址 ${LMS}。`);
  }
  return LMS;
}

function validCookie(cookie) {
  return object(cookie) && typeof cookie.name === 'string' && COOKIE_NAME.test(cookie.name) &&
    typeof cookie.value === 'string' && COOKIE_VALUE.test(cookie.value) &&
    [LMS_HOST, `.${LMS_HOST}`].includes(cookie.domain) &&
    typeof cookie.path === 'string' && cookie.path.startsWith('/') &&
    !/[\x00-\x20;\x7f]/.test(cookie.path);
}

function checkedSession(session) {
  if (!object(session) || session.base_url !== LMS || session.schema_version !== 1 ||
      !Array.isArray(session.cookies) || !session.cookies.length || !session.cookies.every(validCookie) ||
      (session.x_session_id != null &&
       (typeof session.x_session_id !== 'string' || !SESSION_HEADER.test(session.x_session_id)))) {
    throw new CommandError('SESSION_INVALID', '畅课会话无效，请重新登录。', { exit: 4 });
  }
  return session;
}

function createState(directory) {
  const sessionFile = path.join(directory, 'sessions', 'tronclass.json');
  const configFile = path.join(directory, 'config', 'tronclass.json');

  function loadConfig() {
    const payload = readJson(configFile, '畅课配置');
    if (payload === undefined) return { schema_version: 1, base_url: LMS };
    if (!object(payload) || payload.schema_version !== 1 || payload.base_url !== LMS ||
        (payload.device_id != null &&
         (typeof payload.device_id !== 'string' || !DEVICE_ID.test(payload.device_id)))) {
      throw new CommandError('CONFIG_INVALID', '畅课本地配置不合法。', { exit: 2 });
    }
    return payload;
  }

  return {
    configFile,
    configuredUrl: () => loadConfig().base_url,
    setUrl(value) {
      const config = { ...loadConfig(), base_url: trustedBase(value) };
      writeJson(configFile, config, '畅课配置');
      return config.base_url;
    },
    session() {
      const payload = readJson(sessionFile, '畅课会话');
      return payload === undefined ? null : checkedSession(payload);
    },
    saveSession(session) {
      writeJson(sessionFile, checkedSession(session), '畅课会话');
    },
    deleteSession: () => removeFile(sessionFile, '畅课会话'),
    deviceId() {
      const config = loadConfig();
      if (!config.device_id) {
        config.device_id = randomUUID();
        writeJson(configFile, config, '畅课配置');
      }
      return config.device_id;
    },
  };
}

module.exports = { LMS, createState };
