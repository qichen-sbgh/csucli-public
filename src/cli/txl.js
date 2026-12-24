'use strict';

const { invalid } = require('../core/errors');
const {
  loginCasPlatform, platformLogout, platformStatus,
  renderLogout, renderPlatformLogin, renderSessionStatus,
} = require('./cas-login');
const { table } = require('./output');

function positiveInt(value, name, { min = 1, max = 100000 } = {}) {
  const text = String(value ?? '').trim();
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw invalid(`${name} 必须是 ${min} 到 ${max} 的整数。`);
  }
  return number;
}

function renderSearch(data) {
  if (!data.total) return `没有找到 ${data.keyword}。`;
  const first = (data.page - 1) * data.limit + 1;
  const last = first + data.students.length - 1;
  const lines = [`关键词：${data.keyword}，第 ${data.page} 页，共 ${data.total} 条`];
  if (data.students.length) {
    const keys = new Set(data.students.flatMap(student => Object.keys(student)));
    const preferred = ['student_id', 'name', 'sex', 'department', 'role', 'mobile', 'initials', 'role_type', 'avatar', 'detail_url'];
    const fields = [...preferred.filter(key => keys.has(key)), ...[...keys].filter(key => !preferred.includes(key))];
    lines.push(`当前显示 ${first}-${last}`, table(data.students, fields));
  } else {
    lines.push('这一页没有结果。');
  }
  if (data.has_more) lines.push('还有更多结果，可加 --page <页码> 继续查看。');
  return lines.join('\n');
}

function registerTxl(program, platform, context, action) {
  const { terminal } = context;
  const query = action.casQuery('txl');
  const root = program.command('txl').description('学工号通讯录（按姓名或学号查询）');

  action.session(root.command('login')
    .option('--force', '不复用已有会话，重新登录')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤')
    .description('通过学校 CAS 登录通讯录'),
  options => loginCasPlatform(options, context, 'txl', platform), renderPlatformLogin);

  action(root.command('status')
    .option('--verify', '请求通讯录服务核对远端会话')
    .description('检查本地通讯录会话'),
  options => platformStatus(platform, 'txl', options.verify), renderSessionStatus);

  action.session(root.command('logout').description('只清除本地通讯录会话'),
    options => platformLogout(platform, 'txl', terminal, options), renderLogout);

  query(root.command('search <keyword>').description('按姓名或学号统一搜索同年级和同专业（只读）')
    .option('--page <n>', '页码（从 1 开始）', '1')
    .option('--limit <n>', '每页条数（1-100）', '20'), async (options, keyword) => {
    const query = String(keyword ?? '').trim();
    if (!query) throw invalid('搜索关键词不能为空。');
    const page = positiveInt(options.page, 'page');
    const limit = positiveInt(options.limit, 'limit', { max: 100 });
    return platform.client().search({ keyword: query, page, limit });
  }, renderSearch);
}

module.exports = { registerTxl };
