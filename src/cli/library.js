'use strict';

const { CommandError, invalid } = require('../core/errors');
const { loginCasPlatform } = require('./cas-login');
const { table } = require('./output');
const { confirm } = require('./terminal');

const RESERVATION_TYPES = { 1: '普通座位', 3: '研习座位', 4: '考研座位' };

function shorten(value, max = 40) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseDate(value, name = 'date') {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw invalid(`${name} 格式应为 YYYY-MM-DD。`);
  return text;
}

function positiveInt(value, name, { min = 1, max = 100000 } = {}) {
  const text = String(value);
  if (!/^\d+$/.test(text)) throw invalid(`${name} 必须是非负整数。`);
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw invalid(`${name} 必须在 ${min} 到 ${max} 之间。`);
  }
  return number;
}

function reservationType(value) {
  const text = String(value ?? '1').trim();
  if (text === '1' || text === 'normal' || text === '普通座位') return '1';
  if (text === '3' || text === 'study' || text === '研习座位') return '3';
  if (text === '4' || text === 'exam' || text === '考研座位') return '4';
  throw invalid('type 只能是 1（普通座位）、3（研习座位）或 4（考研座位）。');
}

function today(now) {
  const pad = value => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

async function resolveLibrary(client, reference) {
  const value = String(reference ?? '').trim();
  if (!value) throw invalid('必须指定 --library（图书馆 ID 或名称）。');
  const { libraries } = await client.filterOptions();
  const library = libraries.find(item => item.id === value) ||
    libraries.find(item => item.name === value) ||
    libraries.find(item => item.name.includes(value));
  if (!library) throw new CommandError('NOT_FOUND', `未找到图书馆 ${value}。`, { exit: 3 });
  return library;
}

async function resolveArea(client, options, date) {
  const reference = String(options.area ?? '').trim();
  if (!reference) throw invalid('必须指定 --area（区域 ID 或名称）。');
  if (/^\d+$/.test(reference)) return { id: reference, label: reference };
  let areas;
  if (options.library !== undefined) {
    const library = await resolveLibrary(client, options.library);
    areas = (await client.areas({ libraryId: library.id, date })).areas;
  } else {
    const { libraries } = await client.filterOptions();
    areas = [];
    for (const library of libraries) {
      const result = await client.areas({ libraryId: library.id, date });
      areas.push(...result.areas);
    }
  }
  const hit = areas.find(item => item.name === reference) ||
    areas.find(item => item.name_merge === reference) ||
    areas.find(item => item.name.includes(reference));
  if (!hit) throw new CommandError('NOT_FOUND', `未找到座位区域 ${reference}。`, { exit: 3 });
  return { id: hit.id, label: hit.name_merge || hit.name };
}

async function seatsForArea(client, areaId, date) {
  const info = await client.areaInfo(areaId);
  if (info.type === '1') {
    const dayInfo = info.dates.find(item => item.day === date);
    if (!dayInfo) throw invalid(`${info.name_merge || info.name} 在 ${date} 不在可选日期内（可选：${info.dates.map(item => item.day).join('、') || '无'}）。`);
    const slot = dayInfo.times.find(item => item.status === 1) || dayInfo.times[0];
    const result = await client.seats({
      areaId, date, startTime: slot?.start, endTime: slot?.end,
    });
    return { info, result, slot };
  }
  const periods = await client.studyPeriods(areaId);
  const period = periods.find(item => date >= String(item.startDay) && date <= String(item.endDay)) || periods[0];
  if (!period) throw new CommandError('NOT_FOUND', '该区域当前没有开放预约期。', { exit: 3 });
  const result = await client.seats({
    areaId, begdate: String(period.startDay), enddate: String(period.endDay),
  });
  return { info, result, period };
}

async function findReservation(client, recordId) {
  for (const type of ['1', '3', '4']) {
    const { reservations } = await client.reservations({ type, page: 1, limit: 50 });
    const found = reservations.find(item => item.id === String(recordId));
    if (found) return { ...found, study: type !== '1', reservationType: type };
  }
  return null;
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
  return `操作已完成（${data.action}）${data.message ? `：${data.message}` : ''}`;
}

function renderProfile(data) {
  const lines = [
    `姓名：${data.name}`,
    `学号：${data.student_id}`,
  ];
  if (data.card) lines.push(`借书证号：${data.card}`);
  if (data.role) lines.push(`身份：${data.role}`);
  if (data.department) lines.push(`院系：${data.department}`);
  if (data.opac_status) lines.push(`OPAC 状态：${data.opac_status}`);
  return lines.join('\n');
}

function renderLibraries(data) {
  if (!data.libraries.length) return '没有可预约的图书馆。';
  const rows = data.libraries.map(item => ({
    id: item.id, name: item.name, free: item.free, total: item.total,
  }));
  const dates = data.dates.length ? `（可选日期：${data.dates.join('、')}）` : '';
  return `共 ${data.libraries.length} 个图书馆${dates}。\n` + table(rows, ['id', 'name', 'free', 'total']);
}

function renderAreas(data) {
  if (!data.areas.length) return '该图书馆当前没有可预约区域。';
  const rows = data.areas.map(item => ({
    id: item.id,
    name: shorten(item.name, 24),
    floor: item.floor || '-',
    type: item.type_name || '-',
    free: item.free,
    total: item.total,
  }));
  const scope = data.library ? `（${data.library}）` : '';
  return `共 ${data.areas.length} 个区域${scope}。\n` +
    table(rows, ['id', 'name', 'floor', 'type', 'free', 'total']);
}

function renderSeats(data) {
  const rows = data.seats.map(seat => ({
    id: seat.id,
    no: seat.no,
    status: seat.status_name || String(seat.status),
    status_code: seat.status,
  }));
  const scope = `${data.area || '-'}，${data.date || '-'}`;
  return `区域 ${scope}：空闲 ${data.free} / 共 ${data.total}，显示 ${data.seats.length} 个座位。\n` +
    table(rows, ['id', 'no', 'status', 'status_code']);
}

function renderReservations(data) {
  if (!data.reservations.length) return '没有座位预约记录。';
  const rows = data.reservations.map(item => ({
    id: item.id,
    state: item.status_name || String(item.status),
    seat: item.seat_no || '-',
    area: shorten(item.area, 28),
    start: item.start_at || '-',
    signed_in: item.signed_in ? '是' : '否',
  }));
  return `共 ${data.total} 条预约记录（第 ${data.page}/${data.pages || 1} 页）。\n` +
    table(rows, ['id', 'state', 'seat', 'area', 'start', 'signed_in']);
}

function renderViolations(data) {
  if (!data.violations.length) return '没有违约记录。';
  return `共 ${data.total} 条违约记录。\n` +
    table(data.violations.map(item => ({
      id: item.id || '-',
      type: item.type || '-',
      time: item.time || '-',
      seat: item.seat_no || '-',
      area: shorten(item.area, 24),
      note: shorten(item.status_name, 24),
    })), ['id', 'type', 'time', 'seat', 'area', 'note']);
}

function renderSearch(data) {
  if (!data.search_result.length) return `没有找到与“${data.keyword}”相关的资源。`;
  const rows = data.search_result.map(item => ({
    record_id: item.record_id || '-',
    title: shorten(item.title, 34),
    author: shorten(item.author, 20),
    publisher: shorten(item.publisher, 16),
    year: item.year || '-',
    isbn: item.isbn || '-',
  }));
  return `共 ${data.num_found} 条结果（关键词“${data.keyword}”，字段 ${data.field}），显示 ${data.search_result.length} 条。\n` +
    table(rows, ['record_id', 'title', 'author', 'publisher', 'year', 'isbn']);
}

function renderBook(data) {
  const lines = [
    `题名：${data.title || '-'}`,
    `作者：${data.author || '-'}`,
    `出版：${data.publisher || '-'}${data.year ? `（${data.year}）` : ''}`,
    `ISBN：${data.isbn || '-'}`,
  ];
  if (data.subjects.length) lines.push(`主题：${data.subjects.join('；')}`);
  for (const field of data.fields) lines.push(`${field.label}：${field.value}`);
  return lines.join('\n');
}

function renderLoans(data) {
  if (!data.loans.length) return `当前没有在借图书${data.quota !== null ? `（可借额度 ${data.quota}）` : ''}。`;
  const rows = data.loans.map(item => ({
    loan_id: item.loan_id || '-',
    title: shorten(item.title, 30),
    author: shorten(item.author, 16),
    loan_date: item.loan_date || '-',
    due_date: item.due_date || '-',
    location: shorten(item.location, 18),
  }));
  return `当前在借 ${data.total} 本${data.quota !== null ? `（可借额度 ${data.quota}）` : ''}。\n` +
    table(rows, ['loan_id', 'title', 'author', 'loan_date', 'due_date', 'location']);
}

function renderHistory(data) {
  if (!data.history.length) return '没有借阅历史。';
  const rows = data.history.map(item => ({
    title: shorten(item.title, 30),
    author: shorten(item.author, 16),
    loan_date: item.loan_date || '-',
    return_date: item.return_date || '-',
    location: shorten(item.location, 18),
  }));
  return `共 ${data.total} 条借阅历史，显示 ${data.history.length} 条。\n` +
    table(rows, ['title', 'author', 'loan_date', 'return_date', 'location']);
}

function renderRenew(data) {
  if (data.dry_run) return renderAction(data);
  const lines = [`续借完成：成功 ${data.success} 本，失败 ${data.fail} 本。`];
  for (const [key, value] of Object.entries(data.result || {})) lines.push(`${key}：${value}`);
  return lines.join('\n');
}

function renderReserve(data) {
  if (data.dry_run) return renderAction(data);
  const scope = data.type === 'study' ? `研习座位（${data.start_date} ~ ${data.end_date}）` : `普通座位（时段 ${data.segment}）`;
  return `预约完成：${data.area} 座位 ${data.seat_no}，日期 ${data.date}，${scope}${data.message ? `。${data.message}` : ''}`;
}

function registerLibrary(program, platform, context, action) {
  const { terminal } = context;
  const query = action.casQuery('library');
  const root = program.command('library').description('中南大学图书馆（座位预约、馆藏检索、借阅与续借）');

  action.session(root.command('login')
    .option('--force', '不复用已有会话，重新登录')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤')
    .description('通过学校 CAS 登录图书馆座位系统和 OPAC（优先读 CSUCLI_USERNAME / CSUCLI_PASSWORD）'),
  options => loginCasPlatform(options, context, 'library', platform),
  result => result.reused_session ? '已有有效的图书馆会话，无需重新登录。' : '图书馆平台登录成功，本地会话已保存。');

  action(root.command('status').option('--verify', '请求图书馆平台核对远端会话').description('检查本地图书馆会话'),
    async options => {
      const result = await platform.status(options.verify);
      const state = !result.local_session ? 'missing' : result.verified ? 'verified' : 'cached';
      return { platform: 'library', ...result, session_state: state };
    }, result => {
      if (!result.local_session) return '没有本地图书馆会话。';
      if (!result.verified) return '有本地图书馆会话（未检查远端有效性）。';
      return `图书馆会话有效：${result.name}（${result.student_id}）`;
    });

  action.session(root.command('logout').description('移除本地图书馆会话'),
    async () => ({ platform: 'library', ...await platform.logout() }),
    result => result.removed ? '已移除本地图书馆会话。' : '没有本地图书馆会话可移除。');

  query(root.command('profile').description('查看图书馆读者信息'), async () => {
    const [libzw, opac] = await Promise.all([platform.libzw().my(), platform.opac().userInfo()]);
    return { ...libzw, opac_name: opac.name, opac_status: opac.status, opac_expired_at: opac.expired_at };
  }, renderProfile);

  query(root.command('libraries').description('查看可预约的图书馆和空闲座位数')
    .option('--date <date>', '日期 YYYY-MM-DD，默认今天'), async options => {
    const date = parseDate(options.date) || today(context.now());
    return platform.libzw().libraries({ date });
  }, renderLibraries);

  query(root.command('areas').description('查看指定图书馆的各座位区域')
    .requiredOption('--library <id|name>', '图书馆 ID 或名称，例如 1 或 潇湘校区馆')
    .option('--date <date>', '日期 YYYY-MM-DD，默认今天')
    .option('--start-time <hh:mm>', '开始时间 HH:mm')
    .option('--end-time <hh:mm>', '结束时间 HH:mm'), async options => {
    const date = parseDate(options.date) || today(context.now());
    if ((options.startTime === undefined) !== (options.endTime === undefined)) {
      throw invalid('--start-time 和 --end-time 必须同时指定。');
    }
    const library = await resolveLibrary(platform.libzw(), options.library);
    const result = await platform.libzw().areas({
      libraryId: library.id, date, startTime: options.startTime, endTime: options.endTime,
    });
    return { library: result.library?.name || library.name, areas: result.areas };
  }, renderAreas);

  query(root.command('seats').description('查看某区域的座位列表')
    .requiredOption('--area <id|name>', '区域 ID 或名称，例如 41 或 B区')
    .option('--library <id|name>', '区域所属图书馆（按名称查找区域时用于缩小范围）')
    .option('--date <date>', '日期 YYYY-MM-DD，默认今天')
    .option('--available', '只显示空闲座位'), async options => {
    const date = parseDate(options.date) || today(context.now());
    const client = platform.libzw();
    const area = await resolveArea(client, options, date);
    const { info, result } = await seatsForArea(client, area.id, date);
    const seats = options.available ? result.seats.filter(seat => seat.status === 1) : result.seats;
    return {
      area: info.name_merge || info.name || area.label,
      date,
      total: result.total,
      free: result.free,
      seats,
    };
  }, renderSeats);

  query(root.command('reservations').description('查看我的座位预约记录')
    .option('--type <type>', '1 普通座位（默认）、3 研习座位、4 考研座位', '1')
    .option('--page <n>', '页码，默认 1', '1')
    .option('--limit <n>', '每页条数，默认 10', '10'), async options => {
    return platform.libzw().reservations({
      type: reservationType(options.type),
      page: positiveInt(options.page, 'page'),
      limit: positiveInt(options.limit, 'limit', { min: 1, max: 50 }),
    });
  }, renderReservations);

  query(root.command('violations').description('查看座位预约违约记录')
    .option('--type <type>', '1 普通座位（默认）、3 研习座位、4 考研座位', '1'), async options => {
    return platform.libzw().violations({ type: reservationType(options.type) });
  }, renderViolations);

  action.remote(root.command('reserve').description('预约座位（写操作）')
    .requiredOption('--area <id|name>', '区域 ID 或名称')
    .requiredOption('--seat <id|no>', '座位 ID 或座位号，例如 6519 或 XF2B001')
    .requiredOption('--date <date>', '日期 YYYY-MM-DD')
    .option('--library <id|name>', '区域所属图书馆（按名称查找区域时使用）')
    .option('--segment <id>', '时间段 ID（普通座位区域，默认取第一个可用时段）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认预约'), async options => {
    const date = parseDate(options.date, 'date');
    const client = platform.libzw();
    const area = await resolveArea(client, options, date);
    const { info, result } = await seatsForArea(client, area.id, date);
    const reference = String(options.seat).trim();
    const seat = result.seats.find(item => item.id === reference) ||
      result.seats.find(item => item.no === reference) ||
      result.seats.find(item => item.no.toUpperCase() === reference.toUpperCase());
    if (!seat) throw new CommandError('NOT_FOUND', `区域 ${info.name_merge || info.name} 在 ${date} 未找到座位 ${reference}。`, { exit: 3 });
    if (seat.status !== 1) throw invalid(`座位 ${seat.no} 当前状态为“${seat.status_name || seat.status}”，不可预约。`);
    if (options.dryRun) {
      return {
        dry_run: true, action: '预约座位',
        details: {
          区域: info.name_merge || info.name || area.label,
          座位: `${seat.no}（ID ${seat.id}）`,
          日期: date,
          类型: info.type === '1' ? '普通座位' : (info.type_name || '研习/考研座位'),
          时间段: options.segment || '自动选择第一个可用时段',
        },
      };
    }
    await confirm(terminal, options, `确认预约 ${info.name_merge || info.name} 座位 ${seat.no}（${date}）？`);
    const booked = await client.reserveSeat({ areaId: area.id, seatId: seat.id, date, segment: options.segment });
    return {
      action: '预约座位',
      area: info.name_merge || info.name || area.label,
      seat_no: seat.no,
      seat_id: seat.id,
      date,
      ...booked,
    };
  }, renderReserve);

  action.remote(root.command('cancel <record-id>').description('取消座位预约（写操作）')
    .option('--study', '强制按研习/考研座位取消')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认取消'), async (options, recordId) => {
    if (!/^\d+$/.test(String(recordId))) throw invalid('预约记录 ID 必须是正整数。');
    const client = platform.libzw();
    const record = await findReservation(client, recordId);
    const study = options.study || Boolean(record?.study);
    if (options.dryRun) {
      return {
        dry_run: true, action: '取消座位预约',
        details: { 预约记录: recordId, 类型: study ? '研习/考研座位' : '普通座位', ...(record ? { 座位: record.seat_no, 区域: record.area } : {}) },
      };
    }
    await confirm(terminal, options, `确认取消预约记录 ${recordId}${record ? `（${record.area} ${record.seat_no}）` : ''}？`);
    const result = await client.cancelReservation({ recordId, study });
    return { action: '取消座位预约', record_id: String(recordId), ...result };
  }, renderAction);

  action.remote(root.command('signin <record-id>').description('座位签到（写操作）')
    .option('--study', '强制按研习/考研座位签到')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认签到'), async (options, recordId) => {
    if (!/^\d+$/.test(String(recordId))) throw invalid('预约记录 ID 必须是正整数。');
    const client = platform.libzw();
    const record = await findReservation(client, recordId);
    const study = options.study || Boolean(record?.study);
    if (options.dryRun) {
      return { dry_run: true, action: '座位签到', details: { 预约记录: recordId, 类型: study ? '研习/考研座位' : '普通座位' } };
    }
    await confirm(terminal, options, `确认对预约记录 ${recordId} 签到？`);
    const result = await client.signIn({ recordId, study });
    return { action: '座位签到', record_id: String(recordId), ...result };
  }, renderAction);

  action.remote(root.command('leave <record-id>').description('临时离开（保留座位，写操作）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认临时离开'), async (options, recordId) => {
    if (!/^\d+$/.test(String(recordId))) throw invalid('预约记录 ID 必须是正整数。');
    if (options.dryRun) return { dry_run: true, action: '临时离开', details: { 预约记录: recordId } };
    await confirm(terminal, options, `确认对预约记录 ${recordId} 执行临时离开？`);
    const result = await platform.libzw().leave({ recordId });
    return { action: '临时离开', record_id: String(recordId), ...result };
  }, renderAction);

  action.remote(root.command('checkout <record-id>').description('签离并释放座位（写操作）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认签离'), async (options, recordId) => {
    if (!/^\d+$/.test(String(recordId))) throw invalid('预约记录 ID 必须是正整数。');
    if (options.dryRun) return { dry_run: true, action: '签离座位', details: { 预约记录: recordId } };
    await confirm(terminal, options, `确认对预约记录 ${recordId} 签离并释放座位？`);
    const result = await platform.libzw().checkout({ recordId });
    return { action: '签离座位', record_id: String(recordId), ...result };
  }, renderAction);

  query(root.command('search <keyword>').description('检索图书馆馆藏资源（纸本/电子）')
    .option('--field <field>', '检索字段：keyword（默认）、title、author、isbn、classNo、publisher、subject', 'keyword')
    .option('--match <mode>', '匹配模式代码：01（默认）、02、03', '01')
    .option('--page <n>', '页码，默认 1', '1')
    .option('--limit <n>', '每页条数，默认 10', '10'), async (options, keyword) => {
    const text = String(keyword).trim();
    if (!text) throw invalid('检索关键词不能为空。');
    const match = String(options.match).trim();
    if (!['01', '02', '03'].includes(match)) throw invalid('match 只能是 01、02 或 03。');
    const page = positiveInt(options.page, 'page');
    const rows = positiveInt(options.limit, 'limit', { min: 1, max: 50 });
    return platform.opac().search({ keyword: text, field: options.field, matchMode: match, page, rows });
  }, renderSearch);

  query(root.command('book <record-id>').description('查看书目详情'),
    async (options, recordId) => {
      if (!/^\d+$/.test(String(recordId))) throw invalid('书目记录 ID 必须是正整数。');
      return platform.opac().bookDetail(String(recordId));
    }, renderBook);

  query(root.command('loans').description('查看当前借阅')
    .option('--page <n>', '页码，默认 1', '1')
    .option('--limit <n>', '每页条数，默认 10', '10'), async options => {
    return platform.opac().loans({
      page: positiveInt(options.page, 'page'),
      rows: positiveInt(options.limit, 'limit', { min: 1, max: 50 }),
    });
  }, renderLoans);

  query(root.command('history').description('查看借阅历史')
    .option('--page <n>', '页码，默认 1', '1')
    .option('--limit <n>', '每页条数，默认 10', '10'), async options => {
    return platform.opac().loanHistory({
      page: positiveInt(options.page, 'page'),
      rows: positiveInt(options.limit, 'limit', { min: 1, max: 50 }),
    });
  }, renderHistory);

  action.remote(root.command('renew <loan-id...>').description('续借图书（写操作）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认续借'), async (options, loanIds) => {
    const ids = loanIds.map(String);
    if (!ids.length) throw invalid('必须指定至少一个借阅 ID。');
    for (const id of ids) if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalid(`借阅 ID 格式无效：${id}`);
    if (options.dryRun) {
      return { dry_run: true, action: '续借图书', details: { 借阅ID: ids.join(', ') } };
    }
    await confirm(terminal, options, `确认续借 ${ids.length} 本图书（${ids.join(', ')}）？`);
    const result = await platform.opac().renew(ids);
    return { action: '续借图书', loan_ids: ids, ...result };
  }, renderRenew);
}

module.exports = { registerLibrary };
