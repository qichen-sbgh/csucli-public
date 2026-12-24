'use strict';

const { CommandError, invalid } = require('../core/errors');
const { confirm } = require('./terminal');

const RENEWABLE = new Set(['AUTH_REQUIRED', 'AUTH_EXPIRED', 'SESSION_INVALID']);

function credentialsRequired() {
  return new CommandError(
    'CREDENTIALS_REQUIRED',
    '请同时注入 CSUCLI_USERNAME 和 CSUCLI_PASSWORD，或在交互终端登录。macOS 也可运行 csucli auth credentials set。',
    { exit: 4 },
  );
}

async function readCredentials(terminal) {
  const username = (await terminal.ask('学号/工号：')).trim();
  const password = await terminal.ask('统一身份认证密码：', true);
  if (!username || !password) throw credentialsRequired();
  return { username, password };
}

async function authenticateCas(options, { env, terminal, credentialStore }, connect) {
  const { silent, saveCredentials } = options;
  const interactive = !silent && terminal.interactive && !options.json;
  const username = env.CSUCLI_USERNAME?.trim();
  const password = env.CSUCLI_PASSWORD;
  const explicit = username !== undefined || password !== undefined;
  if (saveCredentials) {
    if (!credentialStore.supported) {
      throw new CommandError('KEYCHAIN_UNAVAILABLE', '保存凭据只支持 macOS 钥匙串。请用系统凭据管理器注入 CAS 环境变量。', { exit: 4 });
    }
    if (!interactive) {
      throw new CommandError('INTERACTIVE_REQUIRED', '请在交互终端登录并保存凭据，不要加 --json。', { exit: 2 });
    }
    if (explicit) throw invalid('不会把环境变量中的凭据写入钥匙串。请取消设置 CAS 环境变量后交互登录。');
  }
  if (explicit && (!username || !password)) {
    throw new CommandError('CREDENTIALS_INCOMPLETE', '必须同时提供非空的 CSUCLI_USERNAME 和 CSUCLI_PASSWORD。', { exit: 4 });
  }
  const report = options.diagnose ? event => terminal.note(`[auth] ${JSON.stringify(event)}`) : undefined;
  const reportCredentials = (source, credentials) => {
    report?.({ stage: 'credentials', source });
    return credentials;
  };
  let saved;
  let entered;
  const getCredentials = async () => {
    if (explicit) return reportCredentials('environment', { username, password });
    if (!saveCredentials) {
      saved = credentialStore.get();
      if (saved) return reportCredentials('keychain', saved);
    }
    if (interactive) {
      entered = await readCredentials(terminal);
      return reportCredentials('terminal', entered);
    }
    throw credentialsRequired();
  };

  const attempt = (get, reuseCas) => {
    if (!silent && !options.json) terminal.note('正在连接学校统一身份认证…');
    return connect({
      readCredentials: get, reuseCas,
      captcha: interactive ? terminal.captcha.bind(terminal) : undefined,
      report,
    });
  };
  if (silent) {
    const credentials = await getCredentials();
    return attempt(() => credentials, false);
  }
  try {
    const result = await attempt(getCredentials, !options.force && !explicit && !saveCredentials);
    if (!saveCredentials) return result;
    credentialStore.save(entered);
    return { ...result, credentials_saved: true };
  } catch (error) {
    if (!(error instanceof CommandError) || error.code !== 'AUTH_CREDENTIALS_REJECTED' || !saved || !interactive) {
      throw error;
    }
    const answer = await terminal.ask('学校拒绝了已保存的凭据。是否更新并重试一次？ [y/N] ');
    if (!/^y(?:es)?$/i.test(answer.trim())) throw error;
    const updated = await readCredentials(terminal);
    const result = await attempt(() => reportCredentials('terminal', updated), false);
    try {
      credentialStore.save(updated);
    } catch (saveError) {
      if (!(saveError instanceof CommandError)) throw saveError;
      terminal.note(`认证已完成，但没能更新钥匙串：${saveError.message}`);
    }
    return result;
  }
}

async function runCasQuery(options, context, name, execute) {
  try {
    return await execute();
  } catch (error) {
    if (options.autoLogin === false || !(error instanceof CommandError) || !RENEWABLE.has(error.code)) throw error;
    try {
      await loginCasPlatform({ ...options, silent: true, force: true }, context, name, context.platforms[name]);
    } catch (loginError) {
      if (!(loginError instanceof CommandError)) throw loginError;
      if (loginError.code === 'CREDENTIALS_REQUIRED') {
        const setup = context.credentialStore.supported
          ? '一次性启用自动登录：csucli auth login --save-credentials。'
          : '为进程注入 CSUCLI_USERNAME 和 CSUCLI_PASSWORD 可启用自动登录。';
        throw new CommandError(error.code, `${error.message} ${setup}`, error);
      }
      if (loginError.code === 'AUTH_CREDENTIALS_REJECTED') {
        throw new CommandError(loginError.code, `${loginError.message} 请更新 CAS 凭据后再查询。`, loginError);
      }
      throw loginError;
    }
    return execute();
  }
}

async function loginCasPlatform(options, context, name, platform) {
  if (!options.force) {
    try {
      const checked = await platform.status(true);
      if (checked.verified) return { platform: name, ...checked, session_state: 'verified', reused_session: true };
    } catch (error) {
      if (!(error instanceof CommandError) || !['AUTH_EXPIRED', 'SESSION_INVALID'].includes(error.code)) throw error;
    }
  }
  const casSession = options.rememberCas && name === 'tronclass' ? context.casSessionStore : undefined;
  if (casSession && !casSession.supported) {
    throw new CommandError('KEYCHAIN_UNAVAILABLE', 'CAS 会话保存目前只支持 macOS 钥匙串。', { exit: 4 });
  }
  const result = await authenticateCas(options, context, loginOptions => platform.login({ ...loginOptions, casSession }));
  return { platform: name, ...result, session_state: 'verified', reused_session: false };
}

async function platformStatus(platform, name, verify) {
  const result = await platform.status(verify);
  const sessionState = !result.local_session ? 'missing' : result.verified ? 'verified' : 'cached';
  return { platform: name, ...result, session_state: sessionState };
}

async function platformLogout(platform, name, terminal, options) {
  if (options.remote) await confirm(terminal, options, `确认退出 ${name} 远端会话？`);
  return { platform: name, ...await platform.logout(options.remote) };
}

function renderPlatformLogin(result) {
  if (result.reused_session) return '已有有效会话，无需重新登录。';
  if (result.reused_cas_session) return '已复用终端 CAS 登录态，平台会话已保存。';
  if (result.cas_session_cached === true) return '登录成功，平台会话和终端 CAS 登录态已分别保存。';
  if (result.cas_session_cached === false) return '平台登录成功；CLI 未缓存可复用的 CAS 登录态。';
  return '登录成功，本地会话已保存。';
}

function renderSessionStatus(result) {
  if (!result.local_session) return '没有本地会话。';
  return result.verified ? '会话有效。' : '有本地会话（未检查远端有效性）。';
}

function renderLogout(result) {
  return result.removed ? '已移除本地会话。' : '没有本地会话可移除。';
}

module.exports = {
  authenticateCas, loginCasPlatform, platformLogout, platformStatus, readCredentials, runCasQuery,
  renderLogout, renderPlatformLogin, renderSessionStatus,
};
