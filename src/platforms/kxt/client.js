'use strict';

const { CommandError, object } = require('../../core/errors');
const { discardBody, jsonBody } = require('../../core/http');
const { loginWithPassword } = require('./login');
const { sameAccount, sessionFields } = require('./session');

const ORIGIN = 'https://wedsk12.weds.com.cn:8081';
const CREDENTIALS_REJECTED = /(?:用户名|学号|帐号|账号|用户|账户).{0,12}(?:不存在|密码错误|密码有误)|密码.{0,6}(?:错误|不正确|不匹配|有误)|invalid credentials|incorrect password/i;

function upstreamError(httpStatus, code, message, { passwordLogin = false, scan = false } = {}) {
  if (httpStatus === 429 || code === 429 || code === 42901) {
    return new CommandError('KXT_RATE_LIMITED', '酷学途请求过于频繁，请稍后再试。');
  }
  if (httpStatus >= 500 || httpStatus === 408 || code === 408 || (code >= 500 && code < 600)) {
    return new CommandError('KXT_UPSTREAM_ERROR', '酷学途服务暂时不可用。');
  }
  if (httpStatus === 403 || code === 403 || code === 602 || code === 40304 ||
      /微信.{0,12}(未绑定|重新绑定|请先绑定|绑定失效|需绑定)|请重新绑定登录/.test(message ?? '')) {
    return new CommandError('KXT_ACCESS_DENIED', '请先在酷学途官方客户端登录并完成账号绑定。', { exit: 4 });
  }
  if (scan && code === 606) {
    return new CommandError('KXT_CHECKIN_REJECTED', '酷学途未确认本次签到成功，请在官方客户端核对。', { exit: 4 });
  }
  if (/验证码|captcha|verification code/i.test(message ?? '')) {
    return new CommandError('KXT_VERIFICATION_REQUIRED', '学校要求验证码或验证码不正确。请按官方客户端提示完成验证。', { exit: 4 });
  }
  if (passwordLogin && code === 601 && CREDENTIALS_REJECTED.test(message ?? '')) {
    return new CommandError('KXT_LOGIN_REJECTED', '酷学途未接受账号或密码，请核对本人酷学途登录凭据。', { exit: 4 });
  }
  if (httpStatus === 401 || code === 401 || (httpStatus < 300 && code !== 400 && code !== 40001 &&
      /^token\s*(?:过期|失效|expired|invalid)(?:$|[\s。，.!,:：])/i.test(message?.trim() ?? ''))) {
    return new CommandError('KXT_AUTH_EXPIRED', '酷学途会话已失效，请用本人账号重新登录。', { exit: 4 });
  }
  return new CommandError('KXT_UPSTREAM_ERROR', '酷学途未接受请求。');
}

function authRequired() {
  return new CommandError('KXT_AUTH_REQUIRED', '没有酷学途会话。请提供本人酷学途登录凭据或官方微信授权码。', { exit: 4 });
}

function kxtClient(env, request, store) {
  async function read(url, options, errorContext) {
    const response = await request(url, { ...options, cache: 'no-store', timeout: 20000 });
    if (response.status >= 300 && response.status < 400) {
      await discardBody(response);
      throw new CommandError('KXT_REDIRECT_BLOCKED', '酷学途返回跳转，已停止请求，未转发授权信息。');
    }
    const payload = object(response.ok
      ? await jsonBody(response)
      : await jsonBody(response, { required: false }).catch(() => null));
    const rawCode = payload?.Code ?? payload?.code;
    const message = [payload?.Msg, payload?.msg, payload?.message].find(value => typeof value === 'string');
    const code = typeof rawCode === 'string' && /^\d+$/.test(rawCode) ? Number(rawCode) : rawCode;
    if (!response.ok) throw upstreamError(response.status, code, message, errorContext);
    if (!payload) throw new CommandError('KXT_UPSTREAM_RESPONSE', '酷学途未返回预期的数据。');
    if (code !== 600 && !(errorContext?.passwordLogin && code === 0)) {
      throw upstreamError(response.status, code, message, errorContext);
    }
    return payload.Data ?? payload.data;
  }

  async function authorize(login) {
    if (login) return loginWithPassword((url, options) => read(url, options, { passwordLogin: true }), login);
    const code = env.CSUCLI_KXT_WECHAT_CODE;
    if (!code) throw authRequired();
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(code)) {
      throw new CommandError('KXT_AUTH_INVALID', '酷学途授权码格式无效。', { exit: 4 });
    }
    const url = new URL('/user/checkIndex', ORIGIN);
    url.search = new URLSearchParams({ code, client: 'atd-cloud' });
    const session = sessionFields(object(await read(url, { method: 'GET', headers: { Accept: 'application/json' } })));
    if (!session) {
      throw new CommandError('KXT_AUTH_INCOMPLETE', '酷学途未同时返回本人身份与令牌，未查询业务数据。', { exit: 4 });
    }
    return session;
  }

  async function withSession(login, use) {
    const canAuthorize = login || env.CSUCLI_KXT_WECHAT_CODE;
    const previous = store.load();
    if (previous) {
      try {
        return await use(previous);
      } catch (error) {
        if (error.code !== 'KXT_AUTH_EXPIRED' || !canAuthorize) throw error;
      }
    } else if (!canAuthorize) {
      throw authRequired();
    }

    return store.exclusive(async () => {
      const current = store.load();
      const changedAccount = () => new CommandError(
        'KXT_ACCOUNT_CHANGED', '授权与原会话不是同一账号，请先用 csucli kxt session clear 清除旧会话。', { exit: 4 },
      );
      if (previous && !current) throw authRequired();
      if (previous && !sameAccount(previous, current)) throw changedAccount();
      if (current && current.token !== previous?.token) return use(current);

      const next = await authorize(login);
      if (current && !sameAccount(current, next)) throw changedAccount();
      const result = await use(next);
      store.save(next);
      return result;
    });
  }

  async function readOwn({ orgaId, userSerial, token }, path, fields, parse, errorContext) {
    const data = await read(new URL(path, ORIGIN), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Token ${token}` },
      body: JSON.stringify({ ...fields, orgaId, userSerial }),
    }, errorContext);
    return parse(data);
  }

  const readSchedule = (session, week, parse, target = session.userSerial) =>
    readOwn({ ...session, userSerial: target }, '/atd/weekRank', { filterWeek: week }, parse);
  return {
    verifySession: (session, parse) => readSchedule(session, undefined, parse),
    schedule: (week, parse, login, target) => withSession(login, session => readSchedule(session, week, parse, target)),
    history: (date, parse, login) => withSession(login, session => readOwn(session, '/atd/records', { filterDate: date }, parse)),
    scan: (qrInfo, parse, login) => withSession(login, session => readOwn(session, '/Scan/record', { qrInfo }, parse, { scan: true })),
    appealSession() {
      const session = store.load();
      if (!session) throw new CommandError('KXT_AUTH_REQUIRED', '请先运行 csucli kxt login 建立本人会话。', { exit: 4 });
      return {
        schedule: week => readSchedule(session, week, data => data),
        submit: fields => readOwn(session, '/atd/courseAppeal', {
          apiParams: { ...fields, userNo: session.userSerial },
        }, () => undefined),
      };
    },
    login: (login, parse) => withSession(login, async session => {
      await readSchedule(session, undefined, parse);
      return session;
    }),
  };
}

module.exports = { kxtClient };
