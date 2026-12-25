'use strict';

const { Command, CommanderError } = require('commander');
const { version } = require('../../package.json');
const { createCasSessionStore } = require('../auth/cas-session');
const { createCredentialStore } = require('../auth/credentials');
const { CommandError } = require('../core/errors');
const { createTransport } = require('../core/http');
const { dataDirectory } = require('../core/storage');
const { careerPlatform } = require('../platforms/career');
const { ecardPlatform } = require('../platforms/ecard');
const { jwcPlatform } = require('../platforms/jwc');
const { kxtPlatform } = require('../platforms/kxt');
const { libraryPlatform } = require('../platforms/library');
const { mailPlatform } = require('../platforms/mail');
const { newsPlatform } = require('../platforms/news');
const { tronclassPlatform } = require('../platforms/tronclass');
const { utilityPlatform } = require('../platforms/utility');
const { registerAuth } = require('./auth');
const { registerCareer } = require('./career');
const { runCasQuery } = require('./cas-login');
const { describeCommands } = require('./command-index');
const { registerEcard } = require('./ecard');
const { registerJwc } = require('./jwc');
const { registerKxt } = require('./kxt');
const { registerLibrary } = require('./library');
const { registerMail } = require('./mail');
const { registerNews } = require('./news');
const { writeError, writeResult } = require('./output');
const { registerReport } = require('./report');
const { registerSelf } = require('./self');
const { terminal } = require('./terminal');
const { registerTxl } = require('./txl');
const { registerTronClass } = require('./tronclass');
const { txlPlatform } = require('../platforms/txl');
const { registerUtility } = require('./utility');

const argumentErrors = {
  'commander.unknownCommand': '未知命令。',
  'commander.unknownOption': '未知选项。',
  'commander.optionMissingArgument': '选项缺少值。',
  'commander.missingMandatoryOptionValue': '缺少必填选项。',
  'commander.missingArgument': '缺少位置参数。',
  'commander.excessArguments': '位置参数过多。',
  'commander.conflictingOption': '选项互相冲突。',
  'commander.help': '缺少子命令。',
};

async function run(argv, {
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  directory = dataDirectory(env),
  io = terminal(process.stdin, stderr, { directory }),
  fetchImpl = globalThis.fetch,
  credentialStore = createCredentialStore(),
  casSessionStore,
  now = () => new Date(),
} = {}) {
  const program = new Command()
    .name('csucli')
    .description('非官方中南大学命令行工具')
    .version(version)
    .option('--json', '输出一条机器可读 JSON')
    .option('--no-auto-login', '本次不自动登录 CAS 业务平台')
    .exitOverride()
    .configureOutput({
      writeOut: value => stdout.write(value),
      writeErr: value => {
        if (!program.opts().json) stderr.write(value);
      },
    });

  const effectsByCommand = new Map();
  function register(command, execute, render, effects) {
    effectsByCommand.set(command, effects);
    command.action(async (...args) => {
      const invoked = args.pop();
      args.pop();
      const options = invoked.optsWithGlobals();
      const result = await execute(options, ...args);
      writeResult(stdout, options.json, result, render);
    });
  }
  const withEffects = (...effects) => (command, execute, render) => register(
    command, execute, render, effects.map(effect => typeof effect === 'string' ? { kind: effect } : effect),
  );
  const action = Object.assign(withEffects(), {
    withEffects,
    remote: withEffects('remote_write'),
    local: withEffects('local_write'),
    session: withEffects('session_write'),
    logout: withEffects('session_write', { kind: 'remote_write', when_options: ['--remote'] }),
  });

  const request = createTransport(fetchImpl);
  const platform = tronclassPlatform(directory, request);
  const mail = mailPlatform(directory, request);
  const jwc = jwcPlatform(directory, request);
  const ecard = ecardPlatform(directory, request);
  const library = libraryPlatform(directory, request);
  const news = newsPlatform(directory, request);
  const txl = txlPlatform(directory, request);
  const utility = utilityPlatform(directory, request);
  const context = {
    env, now, directory, request, terminal: io, credentialStore, casSessionStore: casSessionStore ?? createCasSessionStore(directory),
    platforms: { tronclass: platform, mail, jwc, ecard, library, txl, news, utility },
  };
  action.casQuery = name => (command, execute, render, effects = []) => register(
    command,
    (options, ...args) => runCasQuery(options, context, name, () => execute(options, ...args)),
    render,
    [{ kind: 'session_write' }, ...effects],
  );
  action(program.command('version').description('查看 csucli 版本'), () => ({ version }), data => data.version);
  registerAuth(program, context, action);
  registerReport(program, context, action);
  registerTronClass(program, platform, context, action);
  registerKxt(program, kxtPlatform(env, fetchImpl, directory), context, action);
  registerMail(program, mail, context, action);
  registerJwc(program, jwc, context, action);
  registerEcard(program, ecard, context, action);
  registerLibrary(program, library, context, action);
  registerTxl(program, txl, context, action);
  registerNews(program, news, context, action);
  registerCareer(program, careerPlatform(request), action);
  registerUtility(program, utility, context, action);
  registerSelf(program, { env, version, describe: prefix => describeCommands(program, effectsByCommand, version, prefix) }, action);

  try {
    await program.parseAsync(argv, { from: 'user' });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode !== 0 && program.opts().json) {
        const message = argumentErrors[error.code] ?? '参数无效。';
        writeError(stdout, stderr, true, new CommandError('INVALID_INPUT', `${message}请查看命令的 --help。`));
      }
      return error.exitCode;
    }
    const failure = error instanceof CommandError
      ? error
      : new CommandError('INTERNAL_ERROR', '命令执行失败，未显示可能含敏感信息的诊断。');
    writeError(stdout, stderr, program.opts().json, failure);
    return failure.exit;
  }
}

module.exports = { run };
