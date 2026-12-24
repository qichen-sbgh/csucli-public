'use strict';

const { createCipheriv } = require('node:crypto');
const { CommandError, object } = require('../../core/errors');
const { createTransport } = require('../../core/http');
const { sessionFields } = require('./session');

const SCHOOL_LOGIN = 'https://classroom.csu.edu.cn/api-atd-app/account/loginCheck?rm=&cal=';
const CSU_ORGA_ID = '10001';
const H5_PASSWORD_KEY = Buffer.from('k;)*(+nmjdsf$#@d', 'utf8');
const CONNECT_FAILURE = Symbol('kxt.connect_failure');
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT']);

function failedToConnect(error) {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(failedToConnect);
  return error?.code === 'UND_ERR_CONNECT_TIMEOUT' || (error?.syscall === 'connect' && CONNECT_ERRORS.has(error.code));
}

function createKxtTransport(fetchImpl) {
  const send = createTransport(fetchImpl);
  return async (url, options) => {
    if (url.href !== SCHOOL_LOGIN) return send(url, options);
    let connectionFailed = false;
    const request = createTransport(async (target, init) => {
      try {
        return await fetchImpl(target, init);
      } catch (error) {
        connectionFailed = failedToConnect(error?.cause ?? error);
        throw error;
      }
    });
    try {
      return await request(url, options);
    } catch (error) {
      if (connectionFailed) error[CONNECT_FAILURE] = true;
      throw error;
    }
  };
}

function defaultPassword(username) {
  const suffix = typeof username === 'string' ? username.trim().match(/(\d{6})$/) : null;
  return suffix ? `Csu@${suffix[1]}` : undefined;
}

async function submitPassword(read, allowHttp, credentials) {
  const { username, password, verificationCode = '' } = credentials || {};
  if (typeof username !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(username) ||
      typeof password !== 'string' || !password || Buffer.byteLength(password) > 1024 ||
      typeof verificationCode !== 'string' || verificationCode.length > 64) {
    throw new CommandError('KXT_CREDENTIALS_INVALID', '酷学途学号、密码或验证码格式无效。', { exit: 4 });
  }

  const url = new URL(SCHOOL_LOGIN);
  if (allowHttp === true) url.protocol = 'http:';
  const cipher = createCipheriv('aes-128-ecb', H5_PASSWORD_KEY, null);
  const pwd = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]).toString('base64');
  let data;
  try {
    data = object(await read(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({ type: 1, loginName: username, pwd, verificationCode, client: 'app-api' }),
    }));
  } catch (error) {
    if (error instanceof CommandError && error.code === 'KXT_AUTH_EXPIRED') {
      throw new CommandError('KXT_LOGIN_REJECTED', '学校拒绝了酷学途登录，请核对账号、密码或验证码。', { exit: 4 });
    }
    throw error;
  }
  const inCsu = Array.isArray(data?.schoolInfo) && data.schoolInfo.some(school =>
    school?.schoolId === 10001 || school?.schoolId === CSU_ORGA_ID);
  const session = inCsu && sessionFields({
    orgaId: CSU_ORGA_ID,
    userSerial: data.userInfo?.userNo,
    token: data.token,
  });
  if (!session || session.userSerial !== username) {
    throw new CommandError('KXT_AUTH_INCOMPLETE', '学校登录未返回与本次账号匹配的中南大学授权。', { exit: 4 });
  }
  return session;
}

async function loginWithPassword(read, { allowHttp, httpsOnly, readCredentials }) {
  const credentials = await readCredentials();
  try {
    return await submitPassword(read, allowHttp, credentials);
  } catch (error) {
    if (!allowHttp && !httpsOnly && error?.[CONNECT_FAILURE] &&
        credentials?.usingDefault && !credentials.verificationCode) {
      return submitPassword(read, true, credentials);
    }
    if (error instanceof CommandError && error.code === 'KXT_LOGIN_REJECTED' && credentials?.canRetry) {
      const fallback = await readCredentials({ defaultRejected: true, username: credentials.username });
      if (fallback && fallback.password !== credentials.password) {
        return submitPassword(read, allowHttp, fallback);
      }
    }
    throw error;
  }
}

module.exports = { createKxtTransport, defaultPassword, loginWithPassword };
