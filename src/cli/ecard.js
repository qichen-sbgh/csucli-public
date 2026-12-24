'use strict';

const qrcode = require('qrcode-terminal');
const { CommandError, invalid } = require('../core/errors');
const { loginCasPlatform } = require('./cas-login');
const { table } = require('./output');
const { confirm } = require('./terminal');

const AUTO_TRANSFER_MODES = { 0: '禁止转账', 1: '只允许自助转账', 2: '自助及自动转账' };
const REFUND_STATUS = { 0: '未审核', 1: '审核通过', 2: '审核未通过' };

function fixed(value) {
  return value === null || value === undefined ? '-' : Number(value).toFixed(2);
}

function shorten(value, max = 40) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseDate(value, name) {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw invalid(`${name} 格式应为 YYYY-MM-DD。`);
  return text;
}

function parseMonth(value) {
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}$/.test(text)) throw invalid('month 格式应为 YYYY-MM。');
  return text;
}

function positiveInt(value, name, { min = 1, max = 100000 } = {}) {
  const text = String(value);
  if (!/^\d+$/.test(text)) throw invalid(`${name}必须是非负整数。`);
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw invalid(`${name}必须在 ${min} 到 ${max} 之间。`);
  }
  return number;
}

function amountValue(value, name, { allowZero = true } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || (!allowZero && number <= 0) || number > 1000000) {
    throw invalid(`${name}必须是${allowZero ? '非负' : '正'}数字（不超过 1000000）。`);
  }
  return Math.round(number * 100) / 100;
}

function parseBillType(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text || ['all', '全部'].includes(text)) return undefined;
  if (['expense', 'consume', '2', '支出', '消费'].includes(text)) return 2;
  if (['income', 'recharge', '1', '收入', '充值'].includes(text)) return 1;
  throw invalid('type 只能是 expense（支出/消费）或 income（充值/收入）。');
}

function parseDirection(value, fallback = 2) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (['expense', 'consume', '2', '支出', '消费'].includes(text)) return 2;
  if (['income', 'recharge', '1', '收入', '充值'].includes(text)) return 1;
  throw invalid('type 只能是 expense（支出）或 income（收入）。');
}

function autoTransferText(auto) {
  const flag = Number(auto?.flag ?? 0);
  const label = AUTO_TRANSFER_MODES[flag] || `模式 ${flag}`;
  if (flag === 1) return `${label}（金额 ¥${fixed(auto.amount)}）`;
  if (flag === 2) return `${label}（金额 ¥${fixed(auto.amount)}，限额 ¥${fixed(auto.limit)}）`;
  return label;
}

async function secretFrom(context, options, { envName, message, required = true }) {
  const fromEnv = context.env[envName];
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  if (context.terminal.interactive && !options.json) {
    const value = (await context.terminal.ask(message, true)).trim();
    if (value) return value;
  }
  if (!required) return null;
  throw new CommandError('INTERACTIVE_REQUIRED', `需要输入${message.replace(/[（(].*$/, '')}：请在交互终端运行，或注入 ${envName}。`, { exit: 4 });
}

async function queryPassword(context, options) {
  const value = await secretFrom(context, options, {
    envName: 'CSUCLI_ECARD_PASSWORD',
    message: '校园卡查询密码（6 位数字）：',
  });
  if (!/^\d{6}$/.test(value)) throw invalid('校园卡查询密码应为 6 位数字。');
  return value;
}

async function newQueryPassword(context, options) {
  const value = await secretFrom(context, options, {
    envName: 'CSUCLI_ECARD_NEW_PASSWORD',
    message: '新查询密码（6 位数字）：',
  });
  if (!/^\d{6}$/.test(value)) throw invalid('校园卡查询密码应为 6 位数字。');
  return value;
}

async function resolveCardAccount(client, options) {
  if (options.account !== undefined) {
    const value = String(options.account).trim();
    if (!value) throw invalid('account 不能为空。');
    return value;
  }
  const { cards } = await client.cards();
  const card = cards.find(item => item.account);
  if (!card) throw new CommandError('NOT_FOUND', '没有可用的校园卡账户。', { exit: 3 });
  return card.account;
}

async function resolvePayAccount(client, options) {
  const { cards } = await client.cards();
  if (options.account !== undefined) {
    const value = String(options.account).trim();
    if (!value) throw invalid('account 不能为空。');
    for (const card of cards) {
      const account = card.accounts.find(item => item.pay_account === value);
      if (account) return { payAccount: value, limits: account.limits };
    }
    return { payAccount: value, limits: null };
  }
  for (const card of cards) {
    const account = card.accounts.find(item => item.pay_account);
    if (account) return { payAccount: account.pay_account, limits: account.limits };
  }
  throw new CommandError('NOT_FOUND', '没有可用的电子账户。', { exit: 3 });
}

function renderProfile(data) {
  const lines = [
    `姓名：${data.name}`,
    `学号：${data.student_id}`,
    `卡账户：${data.card_account || '-'}`,
  ];
  if (data.identity) lines.push(`身份：${data.identity}`);
  if (data.department) lines.push(`院系/班级：${data.department}`);
  if (data.mobile) lines.push(`手机：${data.mobile}`);
  if (data.email) lines.push(`邮箱：${data.email}`);
  return lines.join('\n');
}

function renderCards(data) {
  if (!data.cards.length) return '没有校园卡。';
  const lines = [];
  for (const card of data.cards) {
    lines.push(`卡账户 ${card.account}（${card.card_type || '-'}，${card.status === 'lost' ? '已挂失' : '正常'}）`);
    lines.push(`  姓名：${card.name}（${card.student_id}）  到期：${card.expire_date || '-'}`);
    lines.push(`  卡账户余额：¥${fixed(card.balance)}  电子账户余额：¥${fixed(card.electronic_balance)}`);
    lines.push(`  卡账户转账：${autoTransferText(card.auto_transfer)}`);
    lines.push(`  卡账户限额：单次 ¥${fixed(card.limits.single)} / 当天 ¥${fixed(card.limits.daily)} / 免密 ¥${fixed(card.limits.no_password)}`);
    for (const account of card.accounts) {
      lines.push(`  电子账户 ${account.pay_account}：余额 ¥${fixed(account.balance)}，转账 ${autoTransferText(account.auto_transfer)}，限额 单次 ¥${fixed(account.limits.single)} / 当天 ¥${fixed(account.limits.daily)} / 免密 ¥${fixed(account.limits.no_password)}`);
    }
  }
  return lines.join('\n');
}

function renderTypes(data) {
  return table(data.types.map(item => ({ id: item.id, name: item.name, name_en: item.name_en })), ['id', 'name', 'name_en']);
}

function renderBills(data) {
  const rows = data.records.map(record => ({
    time: record.time || '-',
    change: record.direction === 'expense' ? `-${fixed(record.amount)}`
      : record.direction === 'income' ? `+${fixed(record.amount)}` : fixed(record.amount),
    type: record.type || '-',
    balance: fixed(record.balance),
    description: shorten(record.description || record.merchant, 36),
    order_id: record.order_id || '-',
  }));
  return `共 ${data.total} 条账单（第 ${data.current}/${data.pages || 1} 页），显示 ${data.records.length} 条。\n` +
    table(rows, ['time', 'change', 'type', 'balance', 'description', 'order_id']);
}

function renderStats(data) {
  const lines = [
    `区间：${data.from || '不限'} ~ ${data.to || '不限'}`,
    `收入：¥${fixed(data.income)}  支出：¥${fixed(data.expenses)}  结余：¥${fixed((data.income || 0) - (data.expenses || 0))}`,
  ];
  if (data.expense_categories.length) {
    lines.push('', '支出分类：');
    lines.push(table(data.expense_categories.map(item => ({ name: item.name, amount: fixed(item.amount) })), ['name', 'amount']));
  }
  if (data.income_categories.length) {
    lines.push('', '收入分类：');
    lines.push(table(data.income_categories.map(item => ({ name: item.name, amount: fixed(item.amount) })), ['name', 'amount']));
  }
  return lines.join('\n');
}

function renderDaily(data) {
  const nonzero = data.days.filter(day => Number(day.amount) !== 0);
  const rows = (nonzero.length ? nonzero : data.days).map(day => ({ date: day.date, amount: fixed(day.amount) }));
  const label = data.type === 1 ? '收入' : '支出';
  return `${data.month} ${label}合计：¥${fixed(data.total)}，共 ${nonzero.length} 天有记录。\n` +
    table(rows, ['date', 'amount']);
}

function renderTransferAccounts(data) {
  const rows = data.accounts.map(item => ({
    code: item.code,
    account: item.account,
    pay_account: item.pay_account,
    name: item.name,
    balance: fixed(item.balance),
    state: item.lost ? '已挂失' : '正常',
    can_transfer_out: item.can_transfer_out ? '是' : '否',
  }));
  return table(rows, ['code', 'account', 'pay_account', 'name', 'balance', 'state', 'can_transfer_out']);
}

function renderRefunds(data) {
  const rows = data.records.map(record => ({
    order: record.orderId || record.remark || record.id || '-',
    amount: fixed(record.tranamt === undefined ? undefined : Number(record.tranamt) / 100),
    state: REFUND_STATUS[record.status] || record.status || '-',
    created: record.createDatetime || '-',
    reason: shorten(record.applyReason || '-', 24),
  }));
  return `共 ${data.total} 条退款申请（第 ${data.current}/${data.pages || 1} 页）。\n` +
    table(rows, ['order', 'amount', 'state', 'created', 'reason']);
}

function renderLabels(data) {
  if (!data.labels.length) return '没有标签。';
  return table(data.labels.map(item => ({ id: item.id, name: item.name, remark: item.remark })), ['id', 'name', 'remark']);
}

function renderOrders(data) {
  if (!data.orders.length) return '没有充值订单。';
  const rows = data.orders.map(order => ({
    order_id: order.order_id || '-',
    amount: fixed(order.amount),
    status: order.status === 1 ? '已支付' : order.status === 0 ? '未支付' : (order.status ?? '-'),
    created_at: order.created_at || '-',
    paid_at: order.paid_at || '-',
    pay_id: order.pay_id ?? '-',
  }));
  return `最近 ${data.orders.length} 条充值订单。\n` +
    table(rows, ['order_id', 'amount', 'status', 'created_at', 'paid_at', 'pay_id']);
}

function renderRecharge(data) {
  if (data.dry_run) return renderAction(data);
  const lines = [
    `充值订单已创建：${data.order_id || '-'}`,
    `充值金额：¥${fixed(data.amount)}`,
    `到账账户：${data.target}（${data.target_name}）`,
  ];
  if (data.qr_code_url) {
    lines.push(`支付方式：${data.pay_method || '-'}`, '', renderQrCode(data.qr_code_url), '', `二维码内容：${data.qr_code_url}`);
  } else if (data.web_url) {
    lines.push(`支付方式：${data.pay_method || '-'}`, `支付链接：${data.web_url}`);
  } else {
    lines.push(`支付链接：${data.payment_url}`);
  }
  lines.push('请在浏览器或手机上完成付款，支付成功后余额自动到账；未支付不会扣款。');
  lines.push('支付链接与二维码包含当前登录令牌，请勿分享给他人。');
  return lines.join('\n');
}

function renderQrCode(text) {
  let output = '';
  try {
    qrcode.generate(text, { small: true }, code => { output = code; });
  } catch {
    return '';
  }
  return output.trim();
}

function payMethodName(value) {
  const keyword = String(value ?? '').trim().toLowerCase();
  if (['wechat', 'wx', '微信', '101'].includes(keyword)) return { key: 'wechat', label: '微信' };
  if (['alipay', 'zfb', '支付宝', '102'].includes(keyword)) return { key: 'alipay', label: '支付宝' };
  if (['bank', '银行卡', '63'].includes(keyword)) return { key: 'bank', label: '银行卡' };
  throw invalid('pay/method 只能是 wechat（微信）、alipay（支付宝）或 bank（银行卡）。');
}

async function startOrderPayment(client, orderId, label) {
  const info = await client.payInfo(orderId);
  const method = info.methods.find(item => item.name === label) ||
    info.methods.find(item => item.name.includes(label));
  if (!method) {
    const available = info.methods.map(item => item.name).filter(Boolean).join('、') || '无';
    throw new CommandError('NOT_FOUND', `平台未提供${label}支付方式（可用：${available}）。`, { exit: 3 });
  }
  const payment = await client.startPayment({ orderId, method });
  return { method, payment };
}

function renderPay(data) {
  if (data.dry_run) return renderAction(data);
  const lines = [
    `订单号：${data.order_id || '-'}`,
    `支付方式：${data.pay_method || '-'}`,
  ];
  if (data.qr_code_url) {
    lines.push('', renderQrCode(data.qr_code_url), '', `二维码内容：${data.qr_code_url}`);
  } else if (data.web_url) {
    lines.push(`支付链接：${data.web_url}`);
  } else if (data.payment_url) {
    lines.push(`支付链接：${data.payment_url}`);
  }
  lines.push('支付成功后余额自动到账；未支付不会扣款。');
  lines.push('链接与二维码包含当前登录令牌，请勿分享给他人。');
  return lines.join('\n');
}

function renderAction(data) {
  if (data.dry_run) {
    const lines = [`操作：${data.action}`];
    for (const [key, value] of Object.entries(data.details || {})) {
      if (value !== undefined && value !== null && value !== '') lines.push(`${key}：${value}`);
    }
    lines.push('仅预览；未提交写请求。');
    return lines.join('\n');
  }
  const message = data.message ? `：${data.message}` : '';
  return `操作已完成（${data.action}）${message}`;
}

function registerEcard(program, platform, context, action) {
  const { terminal } = context;
  const query = action.casQuery('ecard');
  const root = program.command('ecard').description('中南大学校园卡（余额、账单、充值、挂失、限额、自动转账、卡内互转、退款等）');

  action.session(root.command('login')
    .option('--force', '不复用已有会话，重新登录')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤')
    .description('通过学校 CAS 登录校园卡（优先读 CSUCLI_USERNAME / CSUCLI_PASSWORD）'),
  options => loginCasPlatform(options, context, 'ecard', platform),
  result => result.reused_session ? '已有有效校园卡会话，无需重新登录。' : '校园卡平台登录成功，本地会话已保存。');

  action(root.command('status').option('--verify', '请求校园卡平台核对远端会话').description('检查本地校园卡会话'),
    async options => {
      const result = await platform.status(options.verify);
      const state = !result.local_session ? 'missing' : result.verified ? 'verified' : 'cached';
      return { platform: 'ecard', ...result, session_state: state };
    }, result => {
      if (!result.local_session) return '没有本地校园卡会话。';
      if (!result.verified) return '有本地校园卡会话（未检查远端有效性）。';
      return `校园卡会话有效：${result.name}（${result.student_id}）`;
    });

  action.logout(root.command('logout').option('--remote', '先请求平台退出，成功后删除本地会话').option('--yes', '确认远端退出')
    .description('退出并移除校园卡会话（默认仅本地）'), async options => {
    if (options.remote) await confirm(terminal, options, '确认退出校园卡远端会话？');
    return { platform: 'ecard', ...await platform.logout(options.remote) };
  }, result => result.removed ? '已移除本地校园卡会话。' : '没有本地校园卡会话可移除。');

  query(root.command('profile').description('查看本人姓名、学号、卡账户和院系'),
    async () => platform.client().profile(), renderProfile);

  query(root.command('cards').description('查看校园卡余额、状态、自动转账和限额'),
    async () => platform.client().cards(), renderCards);

  query(root.command('types').description('列出账单交易类型'),
    async () => platform.client().turnoverTypes(), renderTypes);

  query(root.command('bills').description('查询校园卡账单')
    .option('--type <type>', 'expense（支出/消费）或 income（充值/收入）；默认全部')
    .option('--from <date>', '开始日期 YYYY-MM-DD')
    .option('--to <date>', '结束日期 YYYY-MM-DD')
    .option('--info <text>', '关键词（商户或摘要）')
    .option('--limit <n>', '每页条数，默认 20', '20')
    .option('--page <n>', '页码，默认 1', '1'), async options => {
    const type = parseBillType(options.type);
    const from = parseDate(options.from, 'from');
    const to = parseDate(options.to, 'to');
    if (from && to && from > to) throw invalid('from 不能晚于 to。');
    const size = positiveInt(options.limit, 'limit', { min: 1, max: 100 });
    const current = positiveInt(options.page, 'page', { min: 1, max: 100000 });
    const info = options.info === undefined ? undefined : String(options.info).trim() || undefined;
    return platform.client().bills({ type, from, to, info, size, current });
  }, renderBills);

  query(root.command('stats').description('按时间区间统计收入、支出和分类')
    .option('--from <date>', '开始日期 YYYY-MM-DD')
    .option('--to <date>', '结束日期 YYYY-MM-DD'), async options => {
    const from = parseDate(options.from, 'from');
    const to = parseDate(options.to, 'to');
    if (from && to && from > to) throw invalid('from 不能晚于 to。');
    return platform.client().stats({ from, to });
  }, renderStats);

  query(root.command('daily').description('按月查看每日收入或支出')
    .option('--month <YYYY-MM>', '月份，默认本月')
    .option('--type <type>', 'expense（支出）或 income（收入），默认 expense', 'expense'), async options => {
    const now = context.now();
    const month = options.month === undefined
      ? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
      : parseMonth(options.month);
    const type = parseDirection(options.type, 2);
    return platform.client().daily({ month, type });
  }, renderDaily);

  query(root.command('transfer-accounts').description('查看卡内互转可用的卡账户和电子账户'),
    async () => platform.client().transferAccounts(), renderTransferAccounts);

  query(root.command('refunds').description('查看退款申请记录')
    .option('--limit <n>', '每页条数，默认 20', '20')
    .option('--page <n>', '页码，默认 1', '1'), async options => {
    const size = positiveInt(options.limit, 'limit', { min: 1, max: 100 });
    const current = positiveInt(options.page, 'page', { min: 1, max: 100000 });
    return platform.client().refunds({ size, current });
  }, renderRefunds);

  query(root.command('labels').description('查看账单标签'),
    async () => platform.client().labels(), renderLabels);

  query(root.command('orders').description('查看最近充值订单（最多 10 条）'),
    async () => platform.client().orders(), renderOrders);

  action.remote(root.command('pay <order-id>').description('对已创建的未支付订单发起支付（微信/支付宝二维码）')
    .requiredOption('--method <method>', '支付方式：wechat（微信）、alipay（支付宝）或 bank（银行卡）')
    .option('--dry-run', '仅预览，不发起支付')
    .option('--yes', '确认发起支付'), async (options, orderId) => {
    if (!/^[1-9]\d*$/.test(String(orderId))) throw invalid('订单号必须是正整数。');
    const wanted = payMethodName(options.method);
    const client = platform.client();
    if (options.dryRun) {
      return { dry_run: true, action: '发起支付', details: { 订单号: orderId, 支付方式: `${wanted.label}（${wanted.key}）` } };
    }
    const info = await client.payInfo(orderId);
    const method = info.methods.find(item => item.name === wanted.label) ||
      info.methods.find(item => item.name.includes(wanted.label));
    if (!method) {
      const available = info.methods.map(item => item.name).filter(Boolean).join('、') || '无';
      throw new CommandError('NOT_FOUND', `平台未提供${wanted.label}支付方式（可用：${available}）。`, { exit: 3 });
    }
    await confirm(terminal, options, `确认对订单 ${orderId} 发起${wanted.label}支付？`);
    const payment = await client.startPayment({ orderId, method });
    return { action: '发起支付', order_id: orderId, pay_method: method.name, ...payment };
  }, renderPay);

  action.remote(root.command('recharge').description('创建充值订单并生成支付链接（写操作，不代为付款）')
    .requiredOption('--amount <yuan>', '充值金额（元）')
    .option('--target <target>', '到账账户：卡账户或电子账户（如 900001 或 900001-000），默认当前校园卡账户')
    .option('--pay <method>', '创建订单后直接发起支付：wechat（微信）或 alipay（支付宝）；不填只返回支付页链接')
    .option('--dry-run', '仅预览，不创建订单')
    .option('--yes', '确认创建订单'), async options => {
    const rechargeAmount = amountValue(options.amount, 'amount', { allowZero: false });
    const wanted = options.pay === undefined ? null : payMethodName(options.pay);
    const client = platform.client();
    const config = await client.config();
    const feeitemid = config.front_config.recharge;
    if (!feeitemid) throw new CommandError('NOT_FOUND', '平台未配置校园卡充值项目。', { exit: 3 });
    const feeitem = await client.feeitem(feeitemid);
    if (feeitem.min_amount !== null && rechargeAmount < feeitem.min_amount) {
      throw invalid(`充值金额不能小于 ${feeitem.min_amount} 元。`);
    }
    if (feeitem.max_amount !== null && rechargeAmount > feeitem.max_amount) {
      throw invalid(`充值金额不能大于 ${feeitem.max_amount} 元。`);
    }
    const { accounts } = await client.rechargeAccounts();
    if (!accounts.length) throw new CommandError('NOT_FOUND', '没有可用于充值的校园卡账户。', { exit: 3 });
    let target;
    if (options.target !== undefined) {
      const value = String(options.target).trim();
      if (!value) throw invalid('target 不能为空。');
      target = accounts.find(item => item.target === value) ||
        accounts.find(item => item.account === value && !item.lost);
      if (!target) throw invalid(`未找到充值账户 ${value}，可用 csucli ecard cards 查看可用账户。`);
    } else {
      target = accounts.find(item => !item.lost);
    }
    if (!target) throw invalid('没有状态正常的充值账户。');
    if (target.lost) throw invalid(`充值账户 ${target.target} 已挂失，无法充值。`);
    if (options.dryRun) {
      return {
        dry_run: true, action: '创建充值订单',
        details: {
          充值金额: rechargeAmount.toFixed(2),
          到账账户: `${target.name} ${target.target}`,
          充值项目: feeitem.name || String(feeitemid),
          支付方式: wanted ? `${wanted.label}（${wanted.key}）` : '仅创建订单',
        },
      };
    }
    await confirm(terminal, options, `确认创建 ${rechargeAmount.toFixed(2)} 元校园卡充值订单（到账账户 ${target.name} ${target.target}）？`);
    const result = await client.createRechargeOrder({ amount: rechargeAmount, target: target.target, feeitemid });
    const output = {
      action: '创建充值订单',
      amount: rechargeAmount,
      target: target.target,
      target_name: target.name,
      ...result,
    };
    if (!wanted) return output;
    try {
      const { method, payment } = await startOrderPayment(client, result.order_id, wanted.label);
      if (!payment.qr_code_url && !payment.web_url) {
        throw new CommandError('UPSTREAM_RESPONSE', '平台未返回所选支付方式的入口。');
      }
      return {
        ...output,
        pay_method: method.name,
        ...payment,
        message: '请在浏览器或手机上完成付款，支付成功后余额自动到账。',
      };
    } catch (error) {
      const failure = error instanceof CommandError
        ? error
        : new CommandError('INTERNAL_ERROR', '发起支付失败。');
      throw new CommandError(
        failure.code,
        `订单 ${result.order_id} 已创建，但未能获取支付信息。请先查询原订单，勿重新下单。`,
        { exit: failure.exit, details: { stage: 'start_payment', order_id: result.order_id, order_created: true } },
      );
    }
  }, renderRecharge);

  action.remote(root.command('cancel-order <order-id>').description('取消未支付的充值订单（写操作）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认取消'), async (options, orderId) => {
    if (!/^[1-9]\d*$/.test(String(orderId))) throw invalid('订单号必须是正整数。');
    if (options.dryRun) return { dry_run: true, action: '取消充值订单', details: { 订单号: orderId } };
    await confirm(terminal, options, `确认取消充值订单 ${orderId}？`);
    const result = await platform.client().cancelOrder({ orderId });
    return { action: '取消充值订单', order_id: orderId, ...result };
  }, renderAction);

  action.remote(root.command('lost').description('挂失校园卡（写操作）')
    .option('--account <account>', '卡账户，默认当前校园卡')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认挂失'), async options => {
    const client = platform.client();
    const account = await resolveCardAccount(client, options);
    const config = await client.config();
    const needsPassword = String(config.front_config.lockFlag ?? '') === '1';
    if (options.dryRun) {
      return { dry_run: true, action: '挂失校园卡', details: { 卡账户: account, 需要查询密码: needsPassword ? '是' : '否' } };
    }
    await confirm(terminal, options, `确认挂失校园卡 ${account}？`);
    const password = needsPassword ? await queryPassword(context, options) : undefined;
    const result = await client.lostCard({ account, password });
    return { action: '挂失校园卡', account, ...result };
  }, renderAction);

  action.remote(root.command('unlost').description('解挂校园卡（写操作，需查询密码）')
    .option('--account <account>', '卡账户，默认当前校园卡')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认解挂'), async options => {
    const client = platform.client();
    const account = await resolveCardAccount(client, options);
    const config = await client.config();
    const needsPassword = String(config.front_config.unlockFlag ?? '1') !== '0';
    if (options.dryRun) {
      return { dry_run: true, action: '解挂校园卡', details: { 卡账户: account, 需要查询密码: needsPassword ? '是' : '否' } };
    }
    await confirm(terminal, options, `确认解挂校园卡 ${account}？`);
    const password = needsPassword ? await queryPassword(context, options) : undefined;
    const result = await client.unlostCard({ account, password });
    return { action: '解挂校园卡', account, ...result };
  }, renderAction);

  const limits = root.command('limits').description('设置电子账户支付限额（写操作）');
  action.remote(limits.command('set').description('修改电子账户的当天/单次/免密支付限额（写操作）')
    .option('--account <pay-account>', '电子账户，例如 900001-000；默认第一个电子账户')
    .option('--daily <yuan>', '当天支付限额（元）')
    .option('--single <yuan>', '单次支付限额（元）')
    .option('--nonpwd <yuan>', '免密支付限额（元）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认修改'), async options => {
    const client = platform.client();
    const { payAccount: accountType, limits: existing } = await resolvePayAccount(client, options);
    if (options.daily === undefined && options.single === undefined && options.nonpwd === undefined) {
      throw invalid('至少指定 --daily、--single 或 --nonpwd 之一。');
    }
    const current = existing || {};
    const daily = options.daily === undefined ? Number(current.daily ?? 0) : amountValue(options.daily, 'daily');
    const single = options.single === undefined ? Number(current.single ?? 0) : amountValue(options.single, 'single');
    const noPassword = options.nonpwd === undefined ? Number(current.no_password ?? 0) : amountValue(options.nonpwd, 'nonpwd');
    if (options.dryRun) {
      return {
        dry_run: true, action: '修改支付限额',
        details: { 电子账户: accountType, 当天限额: daily.toFixed(2), 单次限额: single.toFixed(2), 免密限额: noPassword.toFixed(2) },
      };
    }
    await confirm(terminal, options, `确认修改电子账户 ${accountType} 的支付限额？`);
    const result = await client.setLimits({ accountType, daily, single, noPassword });
    return { action: '修改支付限额', account: accountType, ...result };
  }, renderAction);

  const autotransfer = root.command('autotransfer').description('设置卡账户自动转账（写操作）');
  action.remote(autotransfer.command('set').description('修改卡账户转账标识和自动转账金额（写操作）')
    .option('--account <account>', '卡账户，默认当前校园卡')
    .option('--flag <0|1|2>', '0 禁止转账；1 只允许自助转账；2 自助及自动转账')
    .option('--amount <yuan>', '自动转账金额（元），flag=1 或 2 时必填')
    .option('--limit <yuan>', '自动转账限额（元），flag=2 时必填')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认修改'), async options => {
    if (options.flag === undefined) throw invalid('必须指定 --flag 0、1 或 2。');
    const flag = Number(String(options.flag).trim());
    if (![0, 1, 2].includes(flag)) throw invalid('flag 只能是 0、1 或 2。');
    let transferAmount;
    let limit;
    if (flag === 1 || flag === 2) {
      if (options.amount === undefined) throw invalid('flag 为 1 或 2 时必须指定 --amount。');
      transferAmount = amountValue(options.amount, 'amount', { allowZero: false });
    }
    if (flag === 2) {
      if (options.limit === undefined) throw invalid('flag 为 2 时必须指定 --limit。');
      limit = amountValue(options.limit, 'limit', { allowZero: false });
    }
    const client = platform.client();
    const account = await resolveCardAccount(client, options);
    if (options.dryRun) {
      return {
        dry_run: true, action: '修改自动转账',
        details: {
          卡账户: account,
          转账标识: `${flag}（${AUTO_TRANSFER_MODES[flag]}）`,
          自动转账金额: flag ? transferAmount.toFixed(2) : '-',
          自动转账限额: flag === 2 ? limit.toFixed(2) : '-',
        },
      };
    }
    await confirm(terminal, options, `确认修改卡账户 ${account} 的转账设置为 ${flag}（${AUTO_TRANSFER_MODES[flag]}）？`);
    const result = await client.setAutoTransfer({ account, flag, amount: transferAmount, limit });
    return { action: '修改自动转账', account, ...result };
  }, renderAction);

  action.remote(root.command('transfer').description('卡账户与电子账户互转（写操作）')
    .option('--from <target>', '转出账户：CARD、ACCOUNT、卡号或 pay-account；默认 CARD')
    .option('--to <target>', '转入账户：CARD、ACCOUNT、卡号或 pay-account；默认 ACCOUNT')
    .option('--amount <yuan>', '转账金额（元）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认转账'), async options => {
    if (options.amount === undefined) throw invalid('必须指定 --amount。');
    const transferAmount = amountValue(options.amount, 'amount', { allowZero: false });
    const client = platform.client();
    const { accounts } = await client.transferAccounts();
    const pick = reference => {
      const value = String(reference ?? '').trim();
      if (!value) return null;
      const upper = value.toUpperCase();
      return accounts.find(item => item.code === upper) ||
        accounts.find(item => item.pay_account === value) ||
        accounts.find(item => item.account === value && item.code === (upper === 'ACCOUNT' ? 'ACCOUNT' : 'CARD')) ||
        accounts.find(item => item.account === value) ||
        null;
    };
    const from = pick(options.from || 'CARD');
    const to = pick(options.to || 'ACCOUNT');
    if (!from || !to) throw invalid('未找到指定的转出或转入账户，可用 csucli ecard transfer-accounts 查看。');
    if (from.code === to.code && from.pay_account === to.pay_account) throw invalid('转出和转入账户不能相同。');
    if (from.lost) throw invalid('转出账户已挂失，无法转账。');
    if (!from.can_transfer_out) throw invalid('转出账户不允许转出。');
    const config = await client.config();
    const needsPassword = String(config.front_config.transferFlag ?? '0')[0] === '1';
    if (options.dryRun) {
      return {
        dry_run: true, action: '卡内互转',
        details: { 转出: `${from.code} ${from.pay_account}`, 转入: `${to.code} ${to.pay_account}`, 金额: transferAmount.toFixed(2), 需要查询密码: needsPassword ? '是' : '否' },
      };
    }
    await confirm(terminal, options, `确认从 ${from.name}（${from.pay_account}）转出 ${transferAmount.toFixed(2)} 元到 ${to.name}（${to.pay_account}）？`);
    const password = needsPassword ? await queryPassword(context, options) : undefined;
    const result = await client.cardTransfer({
      srcAccount: from.account, srcPayAccount: from.pay_account,
      dstAccount: to.account, dstPayAccount: to.pay_account,
      amount: transferAmount, password,
    });
    return { action: '卡内互转', from: from.pay_account, to: to.pay_account, amount: transferAmount, ...result };
  }, renderAction);

  const password = root.command('password').description('校园卡查询密码（写操作，请勿在命令行明文传密码）');
  action.remote(password.command('change').description('修改银行卡查询密码（写操作，需输入原密码和新密码）')
    .option('--account <account>', '卡账户，默认当前校园卡')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认修改'), async options => {
    const client = platform.client();
    const account = await resolveCardAccount(client, options);
    if (options.dryRun) {
      return { dry_run: true, action: '修改查询密码', details: { 卡账户: account } };
    }
    await confirm(terminal, options, `确认修改卡账户 ${account} 的查询密码？`);
    const oldPassword = await queryPassword(context, options);
    const next = await newQueryPassword(context, options);
    if (context.terminal.interactive && !options.json && context.env.CSUCLI_ECARD_NEW_PASSWORD === undefined) {
      const repeated = (await context.terminal.ask('再次输入新查询密码（6 位数字）：', true)).trim();
      if (repeated !== next) throw invalid('两次输入的新查询密码不一致。');
    }
    const result = await client.modifyPassword({ account, oldPassword, newPassword: next });
    return { action: '修改查询密码', account, ...result };
  }, renderAction);
  action.remote(password.command('send-code').description('向绑定手机号发送找回查询密码验证码（写操作）')
    .option('--account <account>', '卡账户，默认当前校园卡')
    .option('--dry-run', '仅预览，不发送')
    .option('--yes', '确认发送'), async options => {
    const client = platform.client();
    const account = await resolveCardAccount(client, options);
    if (options.dryRun) {
      return { dry_run: true, action: '发送找回密码验证码', details: { 卡账户: account } };
    }
    await confirm(terminal, options, `确认向卡账户 ${account} 绑定手机号发送验证码？`);
    const result = await client.sendFindPasswordCode({ account });
    return { action: '发送找回密码验证码', ...result };
  }, renderAction);
  action.remote(password.command('reset').description('用短信验证码重置查询密码（写操作）')
    .requiredOption('--code <code>', '短信验证码')
    .option('--id <id>', '验证码会话 ID（send-code 返回）')
    .option('--account <account>', '卡账户，默认当前校园卡')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认重置'), async options => {
    const client = platform.client();
    const account = await resolveCardAccount(client, options);
    if (options.dryRun) {
      return { dry_run: true, action: '重置查询密码', details: { 卡账户: account } };
    }
    await confirm(terminal, options, `确认重置卡账户 ${account} 的查询密码？`);
    const next = await newQueryPassword(context, options);
    if (context.terminal.interactive && !options.json && context.env.CSUCLI_ECARD_NEW_PASSWORD === undefined) {
      const repeated = (await context.terminal.ask('再次输入新查询密码（6 位数字）：', true)).trim();
      if (repeated !== next) throw invalid('两次输入的新查询密码不一致。');
    }
    const result = await client.resetPassword({
      account, newPassword: next, code: String(options.code).trim(), verificationId: options.id,
    });
    return { action: '重置查询密码', account, ...result };
  }, renderAction);

  action.remote(root.command('refund <order-id>').description('对指定订单申请退款（写操作）')
    .requiredOption('--amount <yuan>', '退款金额（元）')
    .requiredOption('--reason <reason>', '退款原因')
    .option('--explain <text>', '退款说明', '')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认提交'), async (options, orderId) => {
    const yuan = amountValue(options.amount, 'amount', { allowZero: false });
    if (options.dryRun) {
      return {
        dry_run: true, action: '申请退款',
        details: { 订单号: orderId, 金额: yuan.toFixed(2), 原因: options.reason, 说明: options.explain || '-' },
      };
    }
    await confirm(terminal, options, `确认对订单 ${orderId} 申请退款 ${yuan.toFixed(2)} 元？`);
    const result = await platform.client().refund({
      orderId, amount: yuan, reason: options.reason, explain: options.explain || '',
    });
    return { action: '申请退款', orderId, amount: yuan, ...result };
  }, renderAction);

  const label = root.command('label').description('账单标签（写操作）');
  action.remote(label.command('add').description('给账单添加标签或备注（写操作）')
    .requiredOption('--order-id <id>', '账单订单号')
    .option('--name <name>', '新标签名称')
    .option('--label-id <id>', '已有标签 ID')
    .option('--remark <text>', '备注', '')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认保存'), async options => {
    if (!options.name && options.labelId === undefined) throw invalid('必须指定 --name 或 --label-id。');
    if (options.dryRun) {
      return {
        dry_run: true, action: '保存账单标签',
        details: { 订单号: options.orderId, 标签: options.name || `#${options.labelId}`, 备注: options.remark || '-' },
      };
    }
    await confirm(terminal, options, `确认保存订单 ${options.orderId} 的账单标签？`);
    const result = await platform.client().addLabel({
      orderId: options.orderId, name: options.name, labelId: options.labelId, remark: options.remark || '',
    });
    return { action: '保存账单标签', orderId: options.orderId, ...result };
  }, renderAction);
  action.remote(label.command('remove <id>').description('删除账单标签（写操作）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认删除'), async (options, id) => {
    if (options.dryRun) {
      return { dry_run: true, action: '删除账单标签', details: { 标签ID: id } };
    }
    await confirm(terminal, options, `确认删除标签 ${id}？`);
    const result = await platform.client().removeLabel({ id });
    return { action: '删除账单标签', id, ...result };
  }, renderAction);
}

module.exports = { registerEcard };
