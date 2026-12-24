'use strict';

const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { Option } = require('commander');
const { CommandError, invalid, positiveId } = require('../core/errors');
const { defaultPassword } = require('../platforms/kxt/login');
const { clean, table } = require('./output');
const { confirm } = require('./terminal');

function numberOption(value, name, max) {
  const number = positiveId(value, name);
  if (number > max) throw invalid(`${name}必须在 1 到 ${max} 之间。`);
  return number;
}

const beijingDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

function renderSchedule(data) {
  return table(data.courses.map(course => ({
    日期: course.date,
    节次: `${course.start_period}–${course.end_period}`,
    课程: course.course_name,
    教师: course.teacher,
    教室: course.classroom,
  })), ['日期', '节次', '课程', '教师', '教室']);
}

function appealLabel(course) {
  return `${course.date} 第 ${course.start_period}–${course.end_period} 节「${clean(course.course_name)}」`;
}

function renderAppeals(data) {
  if (!data.appeals.length) return '所查周次和日期内，没有可补签或补签中的课次。';
  return table(data.appeals.map(course => ({
    日期: course.date,
    节次: `${course.start_period}–${course.end_period}`,
    课程: course.course_name,
    '课程 ID': course.course_id,
    状态: course.appeal_status === 'eligible' ? '可补签' : '补签中',
  })), ['日期', '节次', '课程', '课程 ID', '状态']);
}

async function readQrInput(options) {
  if ((options.qr === undefined) === (options.qrFile === undefined)) {
    throw invalid('必须且只能指定 --qr 或 --qr-file。');
  }
  if (options.qr !== undefined) return options.qr;
  let handle;
  try {
    handle = await fs.open(options.qrFile, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 65536) throw new Error();
    return await handle.readFile('utf8');
  } catch {
    throw invalid('无法读取二维码文本文件（须为普通 UTF-8 文件，不超过 64 KiB）。');
  } finally {
    await handle?.close();
  }
}

function savedUsername(credentialStore) {
  if (!credentialStore?.supported) return undefined;
  try {
    const username = credentialStore.get()?.username;
    return typeof username === 'string' && username.trim() ? username.trim() : undefined;
  } catch {
    return undefined;
  }
}

function passwordLogin(options, env, terminal, credentialStore, { force = false } = {}) {
  const username = env.CSUCLI_KXT_USERNAME?.trim();
  const password = env.CSUCLI_KXT_PASSWORD;
  const allowHttp = options.allowHttpLogin === true;
  const saved = savedUsername(credentialStore);
  if (!force && !allowHttp && username === undefined && password === undefined && saved === undefined) return undefined;
  return {
    allowHttp,
    httpsOnly: options.httpsOnly === true,
    async readCredentials({ defaultRejected = false, username: previousUsername } = {}) {
      const verificationCode = env.CSUCLI_KXT_VERIFICATION_CODE;
      if (allowHttp) terminal.note('注意：酷学途学校登录将使用 HTTP，凭据和登录响应不受 TLS 保护。');
      let loginName = previousUsername ?? username ?? saved;
      if (!loginName) {
        if (!terminal.interactive || options.json) {
          throw new CommandError('KXT_CREDENTIALS_REQUIRED', '请通过 CSUCLI_KXT_USERNAME 提供学号，或在交互终端登录。', { exit: 4 });
        }
        loginName = (await terminal.ask('酷学途学号：')).trim();
      }
      if (!loginName) throw new CommandError('KXT_CREDENTIALS_REQUIRED', '学号不能为空。', { exit: 4 });
      if (defaultRejected) {
        if (!terminal.interactive || options.json) {
          throw new CommandError('KXT_LOGIN_REJECTED', '酷学途未接受默认密码，请通过 CSUCLI_KXT_PASSWORD 提供密码。', { exit: 4 });
        }
        const fallback = await terminal.ask('默认密码登录失败，请输入酷学途密码：', true);
        if (!fallback) throw new CommandError('KXT_CREDENTIALS_REQUIRED', '密码不能为空。', { exit: 4 });
        return { username: loginName, password: fallback, verificationCode, canRetry: false };
      }
      if (password !== undefined) {
        if (!password) throw new CommandError('KXT_CREDENTIALS_REQUIRED', 'CSUCLI_KXT_PASSWORD 不能为空。', { exit: 4 });
        return { username: loginName, password, verificationCode, canRetry: false };
      }
      const derived = defaultPassword(loginName);
      if (derived) {
        return {
          username: loginName, password: derived, verificationCode,
          usingDefault: true, canRetry: terminal.interactive && !options.json,
        };
      }
      if (!terminal.interactive || options.json) {
        throw new CommandError('KXT_CREDENTIALS_REQUIRED', '无法从学号生成默认密码，请通过 CSUCLI_KXT_PASSWORD 提供密码。', { exit: 4 });
      }
      const fallback = await terminal.ask('酷学途密码：', true);
      if (!fallback) throw new CommandError('KXT_CREDENTIALS_REQUIRED', '密码不能为空。', { exit: 4 });
      return { username: loginName, password: fallback, verificationCode, canRetry: false };
    },
  };
}

function registerKxt(program, platform, { env, now, terminal, credentialStore }, action) {
  const schoolLoginOptions = command => command
    .addOption(new Option('--allow-http-login', '直接用 HTTP 登录学校入口；业务请求仍用 HTTPS').conflicts('httpsOnly'))
    .option('--https-only', '禁止默认密码登录的 HTTP 自动回退')
    .addHelpText('after', '\n登录默认先试 HTTPS。用 CLI 生成的默认密码且无验证码时，HTTPS 连接无法建立才自动改用官方 HTTP 入口一次。HTTP 不提供加密保护。');
  const kxt = program.command('kxt').description('酷学途课表和本人打卡结果');
  const schedule = kxt.command('schedule').description('读本人或对方主动分享的课表');
  const list = schoolLoginOptions(schedule.command('list').description('列出课表')
    .option('--week <number>', '学期周次，不填由服务选择本周')
    .option('--date <date>', '只显示该日（YYYY-MM-DD）')
    .option('--student <id>', '查询指定学号的课表（需获明确授权）')
    .option('--shared-file <path>', '离线读取对方主动提供的 csucli JSON 导出'));
  action.session(list, options => platform.schedule({
    week: options.week === undefined ? undefined : numberOption(options.week, '周次', 53),
    date: options.date,
    sharedFile: options.sharedFile,
    student: options.student,
    login: options.sharedFile === undefined ? passwordLogin(options, env, terminal, credentialStore) : undefined,
  }), renderSchedule);
  const today = schoolLoginOptions(schedule.command('today').description('查询北京时间今天的本人课表')
    .option('--student <id>', '查询指定学号的课表（需获明确授权）'));
  action.session(today, async options => {
    const date = beijingDate.format(now());
    return { date, ...await platform.schedule({
      date, student: options.student, login: passwordLogin(options, env, terminal, credentialStore),
    }) };
  }, data => data.courses.length ? renderSchedule(data) : `${data.date} 没有查询到课程。`);
  const login = schoolLoginOptions(kxt.command('login').description('登录酷学途并保存独立会话'));
  action.session(login, options => platform.login(passwordLogin(options, env, terminal, credentialStore, { force: true })),
    () => '酷学途登录成功，会话已保存。');

  const session = kxt.command('session').description('管理本地酷学途会话');
  const status = session.command('status').description('检查酷学途会话，不自动登录')
    .option('--verify', '查询本人课表以验证已缓存的会话，不输出课表');
  action(status, options => platform.sessionStatus(options.verify), ({ session_state: state }) => ({
    missing: '没有本地酷学途会话。',
    cached: '已有本地酷学途会话（未联网验证）。',
    verified: '酷学途会话有效，可查询本人课表。',
  })[state]);
  action.session(session.command('clear').description('只清除本地缓存，不退出官方客户端'),
    () => platform.clearSession(), data => data.removed ? '本地酷学途会话已清除。' : '没有本地酷学途会话。');

  const checkin = kxt.command('checkin').description('查询本人打卡、现场扫码和缺勤补签申请');
  const history = schoolLoginOptions(checkin.command('history').description('查询指定日期的本人打卡记录')
    .requiredOption('--date <date>', '查询日期（YYYY-MM-DD）'));
  action.session(history, options => platform.checkinHistory(options.date, passwordLogin(options, env, terminal, credentialStore)),
    rows => table(rows.map(row => ({
      日期: row.date, 时间: row.time, 地点: row.classroom, 方式: row.method,
    })), ['日期', '时间', '地点', '方式']));
  const scan = schoolLoginOptions(checkin.command('scan').description('提交一次本人现场二维码打卡')
    .option('--qr <text>', '已解码的二维码文本（可能留在命令历史）')
    .option('--qr-file <path>', '包含已解码二维码文本的 UTF-8 文件')
    .option('--yes', '跳过签到确认'));
  action.withEffects('session_write', 'remote_write')(scan, async options => {
    const qrInfo = await readQrInput(options);
    await confirm(terminal, options, '确认提交本人扫码打卡？');
    return platform.checkinScan(qrInfo, passwordLogin(options, env, terminal, credentialStore));
  }, result => `打卡结果：${result.status === 'checked_in' ? '签到成功' : '已识别'}${result.classroom ? `，${result.classroom}` : ''}${result.course_name ? `，${result.course_name}` : ''}。`);

  const appeals = schoolLoginOptions(checkin.command('appeals').description('查询本人可补签或补签中的课次')
    .option('--week <n>', '学期周次（默认服务端当前周）', value => numberOption(value, 'week', 53))
    .option('--date <date>', '仅显示指定日期（YYYY-MM-DD）'));
  action.session(appeals, options => platform.checkinAppeals({
    week: options.week, date: options.date, login: passwordLogin(options, env, terminal, credentialStore),
  }), renderAppeals);

  const appeal = checkin.command('appeal').description('为本人可补签课次提交一次补签申请')
    .option('--week <n>', '学期周次（默认服务端当前周）', value => numberOption(value, 'week', 53))
    .requiredOption('--date <date>', '课次日期（YYYY-MM-DD）')
    .requiredOption('--course-id <id>', '从 checkin appeals 取得的课程 ID')
    .requiredOption('--period <n>', '课次起始节次', value => positiveId(value, '起始节次'))
    .requiredOption('--reason <text>', '本人补签原因（可能留在命令历史）')
    .option('--dry-run', '仅核对和预览，不提交')
    .option('--yes', '确认提交申请');
  action.remote(appeal, options => platform.checkinAppeal({
    week: options.week, date: options.date, id: options.courseId, startPeriod: options.period,
    reason: options.reason, dryRun: options.dryRun,
  }, course => confirm(terminal, options, `确认提交 ${appealLabel(course)} 的补签申请？`)), result => result.dry_run
    ? `${appealLabel(result.course)}\n原因：${clean(result.reason)}\n仅预览，未提交。`
    : `${appealLabel(result.course)} 的补签申请已提交，尚不代表审核通过。`);
}

module.exports = { registerKxt };
