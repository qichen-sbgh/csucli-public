'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const QRCode = require('qrcode');
const qrcode = require('qrcode-terminal');
const { CommandError, invalid } = require('../core/errors');
const {
  platformLogout,
  platformStatus,
  renderLogout,
  renderSessionStatus,
} = require('./cas-login');
const { table } = require('./output');
const { confirm } = require('./terminal');

const beijingDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function fixed(value) {
  return value === null || value === undefined || !Number.isFinite(Number(value))
    ? '-'
    : Number(value).toFixed(2);
}

function positiveInt(value, name, { min = 1, max = 100000 } = {}) {
  const text = String(value ?? '').trim();
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw invalid(`${name} 必须是 ${min} 到 ${max} 的整数。`);
  }
  return number;
}

function parseDate(value, name) {
  const text = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw invalid(`${name} 格式应为 YYYY-MM-DD。`);
  const [year, month, day] = text.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw invalid(`${name} 不是有效日期。`);
  }
  return text;
}

function addDays(dateText, delta) {
  const [year, month, day] = dateText.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + delta));
  return [
    String(date.getUTCFullYear()).padStart(4, '0'),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function rangeSpan(from, to) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  return Math.round((end - start) / 86400000) + 1;
}

function resolveDateRange(options, now) {
  const today = beijingDay.format(now());
  const hasBounds = options.from !== undefined || options.to !== undefined;
  if (hasBounds) {
    if (options.days !== undefined) throw invalid('--days 不能与 --from/--to 同时使用。');
    const to = options.to !== undefined ? parseDate(options.to, 'to') : today;
    const from = options.from !== undefined ? parseDate(options.from, 'from') : addDays(to, -29);
    if (from > to) throw invalid('from 不能晚于 to。');
    if (rangeSpan(from, to) > 366) throw invalid('查询范围不能超过 366 天。');
    return { from, to };
  }
  const days = options.days === undefined
    ? 30
    : positiveInt(options.days, 'days', { min: 1, max: 366 });
  const to = today;
  return { from: addDays(to, -(days - 1)), to };
}

function amountValue(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw invalid('amount 必须是正数，最多两位小数。');
  const number = Number(text);
  if (!Number.isFinite(number) || number <= 0 || number > 1000000) {
    throw invalid('amount 必须是正数（不超过 1000000）。');
  }
  return Math.round(number * 100) / 100;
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

async function saveQrImage(directory, text) {
  const qrDirectory = path.join(directory, 'qr');
  const file = path.join(qrDirectory, `utility-login-${Date.now()}-${randomBytes(4).toString('hex')}.png`);
  try {
    const png = await QRCode.toBuffer(text, {
      type: 'png',
      width: 512,
      margin: 2,
      errorCorrectionLevel: 'M',
    });
    await fs.mkdir(qrDirectory, { recursive: true, mode: 0o700 });
    await fs.writeFile(file, png, { mode: 0o600, flag: 'wx' });
    return file;
  } catch {
    throw new CommandError('QR_SAVE_FAILED', '无法保存登录二维码图片。', { exit: 4 });
  }
}

function renderUtilityLogin(result) {
  return result.reused_session ? '已有有效水电平台会话，无需重新登录。' : '中南大学水电平台登录成功，本地会话已保存。';
}

function renderRooms(data) {
  if (!data.rooms.length) return '没有找到已绑定的宿舍房间。';
  const rows = data.rooms.map(room => ({
    房间: room.address,
    电费余额: `¥${fixed(room.ele_balance)}`,
    水费余额: `¥${fixed(room.water_balance)}`,
    昨日用电: room.ele_daily === null ? '-' : `${fixed(room.ele_daily)}度`,
    昨日用水: room.water_daily === null ? '-' : `${fixed(room.water_daily)}吨`,
    更新时间: room.ele_last_time || room.water_last_time || '-',
  }));
  return `已绑定 ${data.rooms.length} 个房间。\n` +
    table(rows, ['房间', '电费余额', '水费余额', '昨日用电', '昨日用水', '更新时间']);
}

function renderBalance(data) {
  const room = data.room;
  const lines = [
    `房间：${room.address}${room.rechargeable ? '' : '（暂不支持在线充值）'}`,
    `电费余额：¥${fixed(room.ele_balance)}（单价 ¥${fixed(room.ele_price)}/度，昨日 ${fixed(room.ele_daily)} 度）`,
    `水费余额：¥${fixed(room.water_balance)}（单价 ¥${fixed(room.water_price)}/吨，昨日 ${fixed(room.water_daily)} 吨）`,
  ];
  if (data.hot_water) {
    const type = data.hot_water.user_type ? `（${data.hot_water.user_type}）` : '';
    lines.push(`热水账户：余额 ¥${fixed(data.hot_water.balance)}，单价 ¥${fixed(data.hot_water.price)}${type}`);
  } else {
    lines.push('热水账户：暂无可显示的热水账户信息');
  }
  lines.push(`更新时间：电 ${room.ele_last_time || '-'}；水 ${room.water_last_time || '-'}`);
  return lines.join('\n');
}

function renderUsage(data) {
  const lines = [
    `房间：${data.room.address}`,
    `区间：${data.from} 至 ${data.to}`,
    `用电：${fixed(data.electricity.usage)} 度，金额 ¥${fixed(data.electricity.amount)}`,
    `用水：${fixed(data.water.usage)} 吨，金额 ¥${fixed(data.water.amount)}`,
  ];
  if (!data.daily.length) {
    lines.push('该时间段没有用量记录。');
    return lines.join('\n');
  }
  const rows = data.daily.map(day => ({
    日期: day.date || '-',
    表具: day.meter_type || '-',
    用量: fixed(day.usage),
    金额: `¥${fixed(day.amount)}`,
    本次读数: fixed(day.reading),
    上次读数: fixed(day.last_reading),
  }));
  lines.push(table(rows, ['日期', '表具', '用量', '金额', '本次读数', '上次读数']));
  return lines.join('\n');
}

function renderRecords(data) {
  const lines = [`区间：${data.from} 至 ${data.to}`];
  if (data.kind === 'hot-water-usage') {
    lines.push(`热水消费：¥${fixed(data.amount)}，用量 ${fixed(data.usage_liters)} 升，共 ${data.total} 笔`);
    if (data.records.length) {
      const rows = data.records.map(record => ({
        时间: record.time || '-',
        用量升: fixed(record.usage_liters),
        单价: fixed(record.price),
        金额: `¥${fixed(record.amount)}`,
        扣费后余额: `¥${fixed(record.balance_after)}`,
      }));
      lines.push(table(rows, ['时间', '用量升', '单价', '金额', '扣费后余额']));
    } else {
      lines.push('没有找到热水消费记录。');
    }
    return lines.join('\n');
  }
  if (data.kind === 'electricity') {
    const returnedAmount = data.records.reduce((sum, record) => {
      const value = Number(record.amount);
      return Number.isFinite(value) ? sum + value : sum;
    }, 0);
    const suffix = data.total > data.records.length
      ? `（区间共 ${data.total} 笔，当前显示 ${data.records.length} 笔）`
      : '';
    lines.push(`合计：¥${fixed(returnedAmount)}，共 ${data.total} 笔${suffix}`);
  } else {
    lines.push(`热水充值合计：¥${fixed(data.amount)}，共 ${data.total} 笔`);
  }
  if (data.records.length) {
    const rows = data.records.map(record => ({
      订单号: record.order_no || '-',
      金额: `¥${fixed(record.amount)}`,
      支付方式: record.method || '-',
      支付时间: record.paid_at || '-',
      缴费地址: record.account_address || '-',
    }));
    lines.push(table(rows, ['订单号', '金额', '支付方式', '支付时间', '缴费地址']));
  } else {
    lines.push(data.kind === 'electricity' ? '没有找到电费缴费记录。' : '没有找到热水充值记录。');
  }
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

function renderRecharge(data) {
  if (data.dry_run) return renderAction(data);
  const lines = [
    `充值订单已创建：¥${fixed(data.amount)}`,
    `房间：${data.room.address}`,
  ];
  if (data.payment_url) {
    lines.push('', renderQrCode(data.payment_url), '', `支付链接：${data.payment_url}`);
  }
  lines.push('请在浏览器或微信中打开支付链接完成付款；未支付不会扣款。');
  lines.push('支付链接和二维码可能包含登录令牌，请勿分享给他人。');
  return lines.join('\n');
}

async function resolveRoom(client, value) {
  const rooms = await client.rooms();
  if (!rooms.length) throw new CommandError('NOT_FOUND', '没有找到已绑定的宿舍房间。', { exit: 3 });
  if (value === undefined) return rooms[0];
  const wanted = String(value).trim();
  if (!wanted) throw invalid('room 不能为空。');
  const exact = rooms.filter(room =>
    room.room_id === wanted || room.room_name === wanted || room.address === wanted);
  let matches = exact;
  if (!matches.length) {
    const needle = wanted.toLowerCase();
    matches = rooms.filter(room =>
      [room.room_name, room.address, room.building, room.room_no]
        .filter(Boolean)
        .some(item => item.toLowerCase().includes(needle)));
  }
  if (!matches.length) {
    throw new CommandError('NOT_FOUND', `未找到房间 ${wanted}，可用 csucli utility rooms 查看绑定房间。`, { exit: 3 });
  }
  if (matches.length > 1) {
    throw invalid(`房间关键词 ${wanted} 匹配到多个房间，请指定更完整的地址或 room_id。`);
  }
  return matches[0];
}

function parseRecordKind(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (['electricity', '电费'].includes(text)) return 'electricity';
  if (['hot-water', 'hotwater', '热水', '热水充值'].includes(text)) return 'hot-water';
  if (['hot-water-usage', 'water-usage', '热水消费'].includes(text)) return 'hot-water-usage';
  throw invalid('kind 只能是 electricity、hot-water 或 hot-water-usage。');
}

async function loginUtilityPlatform(options, context, platform) {
  if (!options.force) {
    try {
      const checked = await platform.status(true);
      if (checked.verified) {
        return { platform: 'utility', ...checked, session_state: 'verified', reused_session: true };
      }
    } catch (error) {
      if (!(error instanceof CommandError) || !['AUTH_EXPIRED', 'SESSION_INVALID'].includes(error.code)) {
        throw error;
      }
    }
  }
  if (options.json || !context.terminal.interactive) {
    throw new CommandError(
      'INTERACTIVE_REQUIRED',
      '水电平台登录需要微信扫码授权，请在交互终端运行 csucli utility login，不要使用 --json。',
      { exit: 2 },
    );
  }
  const report = options.diagnose
    ? event => context.terminal.note(`[auth] ${JSON.stringify(event)}`)
    : undefined;
  const result = await platform.login({
    interactive: true,
    report,
    now: context.now,
    presentAuthorization: async authUrl => {
      let savedPath = null;
      try {
        savedPath = await saveQrImage(context.directory, authUrl);
        context.terminal.note(`登录二维码图片已保存：${savedPath}`);
      } catch (error) {
        const message = error instanceof CommandError ? error.message : '请检查数据目录写入权限。';
        context.terminal.note(`登录二维码图片保存失败：${message}`);
      }
      context.terminal.note('请使用微信扫码授权“中南大学水电费综合服务”：');
      context.terminal.note(renderQrCode(authUrl));
      context.terminal.note('微信里完成授权后，点击右上角“···”→“复制链接”，再粘贴回调链接或只粘贴 code。');
      context.terminal.note(`微信授权链接：${authUrl}`);
    },
    ask: message => context.terminal.ask(message, true),
  });
  return { platform: 'utility', ...result, session_state: 'verified', reused_session: false };
}

function registerUtility(program, platform, context, action) {
  const { terminal } = context;
  const root = program.command('utility')
    .description('中南大学宿舍水电（房间水电余额、用量、热水账户、缴费记录和电费充值）');

  action.session(root.command('login')
    .option('--force', '不复用已有会话，重新扫码登录')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤')
    .description('通过微信扫码授权登录中南大学水电平台'),
  options => loginUtilityPlatform(options, context, platform), renderUtilityLogin);

  action(root.command('status')
    .option('--verify', '请求水电平台核对远端会话')
    .description('检查本地水电平台会话'),
  options => platformStatus(platform, 'utility', options.verify), renderSessionStatus);

  action.session(root.command('logout').description('清除本地水电平台会话'),
    options => platformLogout(platform, 'utility', terminal, options), renderLogout);

  action(root.command('rooms').description('查看已绑定的宿舍房间和账单余额'),
    async () => ({ rooms: await platform.client().rooms() }), renderRooms);

  action(root.command('balance')
    .option('--room <room>', '房间 ID、地址或关键词；默认第一个绑定房间')
    .description('查看房间水电余额和热水账户'), async options => {
    const client = platform.client();
    const room = await resolveRoom(client, options.room);
    const hotWater = await client.hotWaterAccount();
    return { room, hot_water: hotWater };
  }, renderBalance);

  action(root.command('usage')
    .option('--room <room>', '房间 ID、地址或关键词；默认第一个绑定房间')
    .option('--days <n>', '查询最近 N 天（默认 30）')
    .option('--from <date>', '开始日期 YYYY-MM-DD')
    .option('--to <date>', '结束日期 YYYY-MM-DD')
    .description('查询房间用电和用水量'), async options => {
    const client = platform.client();
    const range = resolveDateRange(options, context.now);
    const room = await resolveRoom(client, options.room);
    const usage = await client.usage({ roomId: room.room_id, ...range });
    return { room, ...range, ...usage };
  }, renderUsage);

  action(root.command('records')
    .option('--kind <kind>', 'electricity（电费缴费）、hot-water（热水充值）或 hot-water-usage（热水消费）', 'electricity')
    .option('--room <room>', '房间 ID、地址或关键词；仅 electricity 使用')
    .option('--days <n>', '查询最近 N 天（默认 30）')
    .option('--from <date>', '开始日期 YYYY-MM-DD')
    .option('--to <date>', '结束日期 YYYY-MM-DD')
    .option('--limit <n>', '最多返回条数（1-100）', '20')
    .description('查询电费缴费、热水充值或热水消费记录'), async options => {
    const kind = parseRecordKind(options.kind);
    if (kind !== 'electricity' && options.room !== undefined) {
      throw invalid('--room 仅适用于 electricity 记录。');
    }
    const limit = positiveInt(options.limit, 'limit', { min: 1, max: 100 });
    const range = resolveDateRange(options, context.now);
    const client = platform.client();
    if (kind === 'electricity') {
      const room = await resolveRoom(client, options.room);
      const result = await client.electricityRecords({
        roomId: room.room_id, ...range, page: 1, size: limit,
      });
      return { kind, room, ...range, ...result };
    }
    if (kind === 'hot-water') {
      const result = await client.hotWaterRecords({ ...range, page: 1, size: limit });
      return { kind, ...range, ...result };
    }
    const result = await client.hotWaterUsageRecords({ ...range, page: 1, size: limit });
    return { kind, ...range, ...result };
  }, renderRecords);

  action.remote(root.command('recharge')
    .requiredOption('--amount <yuan>', '充值金额（元）')
    .option('--room <room>', '房间 ID、地址或关键词；默认第一个绑定房间')
    .option('--dry-run', '仅预览，不创建订单')
    .option('--yes', '确认创建订单')
    .description('为绑定房间创建电费充值订单并生成支付链接（写操作）'), async options => {
    const amount = amountValue(options.amount);
    const client = platform.client();
    const room = await resolveRoom(client, options.room);
    if (!room.rechargeable) throw invalid(`房间 ${room.address} 暂不支持在线充值。`);
    if (options.dryRun) {
      return {
        dry_run: true,
        action: '创建电费充值订单',
        details: {
          充值金额: amount.toFixed(2),
          房间: room.address,
          账户: '电费',
        },
      };
    }
    await confirm(terminal, options, `确认给 ${room.address} 创建 ${amount.toFixed(2)} 元电费充值订单？`);
    const result = await client.createRechargeOrder({ roomId: room.room_id, amount });
    if (!result.payment_url) {
      throw new CommandError(
        'UPSTREAM_RESPONSE',
        '支付下单接口未返回支付链接，订单可能已创建；请先到官方页面核对，勿重复下单。',
        { details: { stage: 'create_payment', order_created: true } },
      );
    }
    return {
      action: '创建电费充值订单',
      amount,
      room,
      ...result,
      message: '请打开支付链接完成付款；未支付不会扣款。',
    };
  }, renderRecharge);
}

module.exports = {
  registerUtility,
  resolveDateRange,
  parseRecordKind,
};
