'use strict';

const { Option } = require('commander');
const { loginCsuCas, verifyCsuCasSession } = require('../auth/csu-cas');
const { CommandError, invalid } = require('../core/errors');
const {
  authenticateCas, loginCasPlatform, platformLogout, platformStatus, readCredentials,
  renderLogout, renderPlatformLogin, renderSessionStatus,
} = require('./cas-login');

function registerAuth(program, context, action) {
  const { platforms, terminal, credentialStore, casSessionStore, request } = context;
  const auth = program.command('auth').description('管理学校 CAS 登录与凭据');
  const platformOption = () => new Option('--platform <name>', '显式操作指定平台会话（兼容旧命令）')
    .choices(Object.keys(platforms));
  const clearCas = () => casSessionStore.supported && casSessionStore.clear();

  const login = auth.command('login').addOption(platformOption())
    .option('--force', '不复用已有会话，重新登录')
    .option('--remember-cas', '在支持时请求学校记住登录（显式指定畅课时也可用）')
    .option('--save-credentials', '交互登录验证成功后，把 CAS 凭据存入 macOS 钥匙串供查询自动登录')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤')
    .description('登录学校 CAS，不登录业务平台');
  action.session(login, async options => {
    if (options.platform) {
      if (options.saveCredentials) throw invalid('--save-credentials 仅用于 csucli auth login，不带 --platform。');
      const result = await loginCasPlatform(options, context, options.platform, platforms[options.platform]);
      if (!result.reused_session) return result;
      return { platform: options.platform, local_session: true, session_state: 'verified', reused_session: true };
    }
    const result = await authenticateCas(options, context, loginOptions => loginCsuCas(request, {
      ...loginOptions, casSession: casSessionStore, rememberCas: options.rememberCas,
    }));
    return { platform: 'cas', ...result };
  }, result => {
    if (result.platform !== 'cas') return renderPlatformLogin(result);
    if (result.reused_session) return '学校 CAS 会话仍有效，无需重新登录。';
    const message = result.local_session
      ? '学校 CAS 登录成功，会话已存入钥匙串；未登录业务平台。'
      : '学校 CAS 登录验证成功；未在本机缓存 CAS 会话，也未登录业务平台。';
    return result.credentials_saved
      ? `${message} CAS 凭据已保存，支持的查询会在需要时自动建立平台会话。`
      : message;
  });

  const cas = auth.command('cas').description('管理本机缓存的 CAS 登录态');
  action.session(cas.command('clear').description('清除本机 CAS 缓存，不退出业务平台'),
    () => ({ removed: clearCas() }),
    result => result.removed ? '已清除本机 CAS 缓存。' : '没有本机 CAS 缓存。');

  const savedCredentials = auth.command('credentials').description('在 macOS 钥匙串管理 CSU 登录凭据');
  action.session(savedCredentials.command('set').description('在本地录入或替换凭据，不联网'), async options => {
    if (!credentialStore.supported) {
      throw new CommandError('KEYCHAIN_UNAVAILABLE', '本地凭据保存只支持 macOS 钥匙串。请注入 CSUCLI_USERNAME 和 CSUCLI_PASSWORD，或交互登录。', { exit: 4 });
    }
    if (options.json || !terminal.interactive) {
      throw new CommandError('INTERACTIVE_REQUIRED', '请在终端交互录入，勿把密码放在命令行参数中。', { exit: 2 });
    }
    credentialStore.save(await readCredentials(terminal));
    return { saved: true };
  }, () => '凭据已存入 macOS 钥匙串。没有发起学校登录。');
  action.session(savedCredentials.command('clear').description('清除已保存的凭据，不退出已登录会话'),
    () => ({ removed: credentialStore.clear() }),
    result => result.removed ? '已清除钥匙串中的 CSU 凭据。' : '钥匙串中没有 CSU 凭据。');

  const status = auth.command('status').addOption(platformOption())
    .option('--verify', '联网核对会话')
    .description('检查本地 CAS 会话');
  action(status, async (options) => {
    if (options.platform) return platformStatus(platforms[options.platform], options.platform, options.verify);
    const cookies = casSessionStore.supported ? casSessionStore.get() : [];
    const localSession = cookies.some(cookie => cookie.key === 'CASTGC');
    if (!options.verify || !localSession) {
      return { platform: 'cas', local_session: localSession, session_state: localSession ? 'cached' : 'missing' };
    }
    if (!await verifyCsuCasSession(request, cookies)) {
      throw new CommandError('AUTH_EXPIRED', 'CAS 会话已失效，请运行 csucli auth login。', { exit: 4 });
    }
    return { platform: 'cas', local_session: true, verified: true, session_state: 'verified' };
  }, renderSessionStatus);

  const logout = auth.command('logout').addOption(platformOption())
    .option('--remote', '先请求指定平台退出，成功后删除其本地会话')
    .option('--yes', '确认远端退出')
    .description('清除本机 CAS 会话，不退出浏览器或业务平台');
  action.withEffects('session_write', { kind: 'remote_write', when_options: ['--remote', '--platform'] })(logout, async options => {
    if (options.platform) return platformLogout(platforms[options.platform], options.platform, terminal, options);
    if (options.remote) throw invalid('CAS 退出仅清除本机缓存；需要远端退出时请指定业务平台。');
    return { platform: 'cas', removed: clearCas() };
  }, renderLogout);
}

module.exports = { registerAuth };
