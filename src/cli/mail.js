'use strict';

const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { CommandError, invalid } = require('../core/errors');
const { loginCasPlatform } = require('./cas-login');
const { clean, fromHtml, table } = require('./output');
const { confirm } = require('./terminal');

const MAX_BODY_FILE = 2 * 1024 * 1024;
const ADDRESS = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

function positiveInt(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const text = String(value);
  if (!/^\d+$/.test(text)) throw invalid(`${name}必须是非负整数。`);
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw invalid(`${name}必须在 ${min} 到 ${max} 之间。`);
  }
  return number;
}

function collectValues(value, previous) {
  return [...previous, ...String(value).split(',').map(item => item.trim()).filter(Boolean)];
}

function validAddresses(values, label) {
  if (!values.length) throw invalid(`${label}不能为空。`);
  if (values.length > 100) throw invalid(`${label}数量过多。`);
  for (const value of values) {
    if (!ADDRESS.test(value)) throw invalid(`${label}格式无效：${value}`);
  }
  return values;
}

function addressList(values) {
  return (Array.isArray(values) ? values : [])
    .map(item => item.name ? `${item.name} <${item.address}>` : item.address)
    .filter(Boolean)
    .join(', ');
}

function renderMessages(data) {
  const rows = data.messages.map(message => ({
    id: message.id,
    date: message.date ?? '-',
    from: message.from,
    subject: message.subject || '（无主题）',
    state: [message.read ? '' : '未读', message.has_attachments ? '附件' : ''].filter(Boolean).join(' ') || '已读',
  }));
  const scope = data.keyword ? `关键词“${data.keyword}”` : data.folder?.name ? `文件夹“${data.folder.name}”` : '邮箱';
  return `共 ${data.total} 封（${scope}），显示 ${data.messages.length} 封。\n` +
    table(rows, ['id', 'date', 'from', 'subject', 'state']);
}

function renderMessage(data) {
  const lines = [
    `主题：${clean(data.subject) || '（无主题）'}`,
    `发件人：${addressList(data.from)}`,
    `收件人：${addressList(data.to)}`,
  ];
  if (data.cc.length) lines.push(`抄送：${addressList(data.cc)}`);
  if (data.date) lines.push(`时间：${data.date}`);
  for (const attachment of data.attachments) {
    lines.push(`附件 ${attachment.index}：${clean(attachment.filename)}（${attachment.content_type}，${attachment.size} bytes）`);
  }
  for (const saved of data.saved_attachments) lines.push(`已保存附件：${saved.path}`);
  const body = data.body_format === 'html' ? data.html : (data.text || fromHtml(data.html));
  lines.push('', body || '（无正文）');
  if (data.raw) lines.push('', '--- 原始邮件 ---', data.raw);
  return lines.join('\n');
}

function renderSend(data) {
  if (data.dry_run) {
    const lines = [
      `收件人：${data.to.join(', ')}`,
      ...(data.cc.length ? [`抄送：${data.cc.join(', ')}`] : []),
      ...(data.bcc.length ? [`密送：${data.bcc.join(', ')}`] : []),
      `主题：${clean(data.subject) || '（无主题）'}`,
      `正文：${data.body_format}，${data.body_bytes} bytes`,
      '仅预览；未发送邮件。',
    ];
    return lines.join('\n');
  }
  return `邮件已发送（发件人：${data.from}，收件人：${data.to.join(', ')}）。`;
}

function renderContacts(data) {
  const rows = data.contacts.map(contact => ({
    id: contact.id,
    name: contact.name || '-',
    email: contact.email || '-',
    mobile: contact.mobile || '-',
    groups: (contact.group_names || contact.groups || []).join(', ') || '-',
  }));
  const scope = data.keyword ? `关键词“${data.keyword}”` : data.group?.name ? `分组“${data.group.name}”` : '通讯录';
  return `共 ${data.total} 位联系人（${scope}），显示 ${data.contacts.length} 位。\n` +
    table(rows, ['id', 'name', 'email', 'mobile', 'groups']);
}

function renderContactAdd(data) {
  if (data.dry_run) {
    return [
      `联系人：${clean(data.name)} <${data.email}>`,
      ...(data.mobile ? [`手机：${clean(data.mobile)}`] : []),
      ...(data.org ? [`单位：${clean(data.org)}`] : []),
      ...(data.title ? [`职位：${clean(data.title)}`] : []),
      ...(data.note ? [`备注：${clean(data.note)}`] : []),
      ...(data.groups.length ? [`分组：${data.groups.join(', ')}`] : []),
      '仅预览；未添加联系人。',
    ].join('\n');
  }
  return data.added
    ? `已添加联系人：${clean(data.name)} <${data.email}>（ID ${data.id ?? '-'}）`
    : `联系人已存在，未重复添加：${clean(data.name)} <${data.email}>（ID ${data.id ?? '-'}）`;
}

async function readBodyFile(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BODY_FILE) throw new Error();
    return await handle.readFile('utf8');
  } catch {
    throw invalid('无法读取正文文件（须为普通 UTF-8 文件，不超过 2 MiB）。');
  } finally {
    await handle?.close();
  }
}

function registerMail(program, platform, context, action) {
  const { terminal } = context;
  const query = action.casQuery('mail');
  const root = program.command('mail').description('中南大学邮箱（Coremail）');

  action.session(root.command('login')
    .option('--force', '不复用已有会话，重新登录')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤')
    .description('通过学校 CAS 登录邮箱（优先读 CSUCLI_USERNAME / CSUCLI_PASSWORD）'),
  options => loginCasPlatform(options, context, 'mail', platform),
  result => result.reused_session ? '已有有效邮箱会话，无需重新登录。' : '邮箱登录成功，本地会话已保存。');

  action(root.command('status').option('--verify', '请求邮箱服务核对远端会话').description('检查本地邮箱会话'),
    async options => {
      const result = await platform.status(options.verify);
      const state = !result.local_session ? 'missing' : result.verified ? 'verified' : 'cached';
      return { platform: 'mail', ...result, session_state: state };
    }, result => {
      if (!result.local_session) return '没有本地邮箱会话。';
      if (!result.verified) return '有本地邮箱会话（未检查远端有效性）。';
      return result.email ? `邮箱会话有效：${result.email}` : '邮箱会话有效。';
    });

  query(root.command('folders').description('列出邮箱文件夹和未读数'),
    async () => ({ folders: await platform.client().folders() }),
    data => table(data.folders.map(folder => ({
      id: folder.id, name: folder.name, total: folder.total, unread: folder.unread,
    })), ['id', 'name', 'total', 'unread']));

  query(root.command('list').description('列出邮件')
    .option('--folder <name|id>', '文件夹名称或 ID', 'inbox')
    .option('--limit <n>', '返回数量（1-100）', '20')
    .option('--start <n>', '起始偏移（默认 0）', '0')
    .option('--unread', '只看未读邮件'), async options => {
    const limit = positiveInt(options.limit, 'limit', { min: 1, max: 100 });
    const start = positiveInt(options.start, 'start', { max: 1000000 });
    const client = platform.client();
    const folder = await client.resolveFolder(options.folder);
    const result = await client.list({ folderId: folder.id, start, limit, unread: options.unread === true });
    return { folder, start, limit, ...result };
  }, renderMessages);

  query(root.command('search <keyword>').description('搜索邮件')
    .option('--limit <n>', '返回数量（1-100）', '20')
    .option('--start <n>', '起始偏移（默认 0）', '0'), async (options, keyword) => {
    const text = String(keyword ?? '').trim();
    if (!text) throw invalid('搜索关键词不能为空。');
    const limit = positiveInt(options.limit, 'limit', { min: 1, max: 100 });
    const start = positiveInt(options.start, 'start', { max: 1000000 });
    const result = await platform.client().search(text, { start, limit });
    return { keyword: text, start, limit, ...result };
  }, renderMessages);

  query(root.command('read <mid>').description('查看邮件内容')
    .option('--html', '显示原始 HTML 正文')
    .option('--raw', '同时输出原始 RFC822 邮件')
    .option('--save-attachments <dir>', '将附件保存到指定目录'), async (options, mid) => {
    const data = await platform.client().read(mid, {
      includeRaw: options.raw === true,
      saveAttachmentsDir: options.saveAttachments,
    });
    return { ...data, body_format: options.html ? 'html' : 'text' };
  }, renderMessage, [{ kind: 'local_write', when_options: ['--save-attachments'] }]);

  action.remote(root.command('send').description('发送邮件')
    .option('--to <address>', '收件人地址，可重复或逗号分隔', collectValues, [])
    .option('--cc <address>', '抄送地址，可重复或逗号分隔', collectValues, [])
    .option('--bcc <address>', '密送地址，可重复或逗号分隔', collectValues, [])
    .option('--subject <text>', '邮件主题', '')
    .option('--body <text>', '邮件正文')
    .option('--body-file <path>', '从 UTF-8 文件读取正文')
    .option('--html', '正文按 HTML 发送')
    .option('--dry-run', '仅预览，不发信')
    .option('--yes', '确认发送'), async options => {
    const to = validAddresses(options.to, '收件人');
    const cc = options.cc.length ? validAddresses(options.cc, '抄送') : [];
    const bcc = options.bcc.length ? validAddresses(options.bcc, '密送') : [];
    if ((options.body === undefined) === (options.bodyFile === undefined)) {
      throw invalid('必须且只能指定 --body 或 --body-file。');
    }
    const body = options.body !== undefined ? String(options.body) : await readBodyFile(options.bodyFile);
    if (Buffer.byteLength(body) > MAX_BODY_FILE) throw invalid('邮件正文过长。');
    const subject = String(options.subject ?? '');
    if (subject.length > 500) throw invalid('邮件主题过长。');
    const plan = {
      to, cc, bcc, subject,
      body_format: options.html ? 'html' : 'text',
      body_bytes: Buffer.byteLength(body),
    };
    if (options.dryRun) return { dry_run: true, ...plan };
    await confirm(terminal, options, `确认发送邮件到 ${to.join(', ')}？主题：${clean(subject) || '（无主题）'}`);
    const result = await platform.client().send({ to, cc, bcc, subject, body, html: options.html === true });
    return result;
  }, renderSend);

  const contacts = root.command('contacts').description('管理邮箱通讯录');

  query(contacts.command('list').description('列出联系人')
    .option('--group <group>', '按分组筛选（名称或 ID）')
    .option('--limit <n>', '返回数量（1-500）', '50')
    .option('--start <n>', '起始偏移（默认 0）', '0'), async options => {
    const limit = positiveInt(options.limit, 'limit', { min: 1, max: 500 });
    const start = positiveInt(options.start, 'start', { max: 1000000 });
    const client = platform.client();
    const [rawContacts, groups] = await Promise.all([client.contacts(), client.contactGroups()]);
    const names = new Map(groups.map(group => [group.id, group.name]));
    const all = rawContacts.map(contact => ({
      ...contact, group_names: contact.groups.map(id => names.get(id) || id),
    }));
    let selected = all;
    let groupInfo = null;
    if (options.group !== undefined && String(options.group).trim()) {
      const text = String(options.group).trim();
      groupInfo = groups.find(group => group.id === text) ||
        groups.find(group => group.name === text) ||
        groups.find(group => group.name.toLowerCase() === text.toLowerCase()) || null;
      if (!groupInfo) throw new CommandError('NOT_FOUND', `未找到联系人分组：${text}`, { exit: 3 });
      selected = all.filter(contact => contact.groups.includes(groupInfo.id));
    }
    return { group: groupInfo, total: selected.length, start, limit, contacts: selected.slice(start, start + limit) };
  }, renderContacts);

  query(contacts.command('search <keyword>').description('搜索联系人')
    .option('--limit <n>', '返回数量（1-500）', '50'), async (options, keyword) => {
    const text = String(keyword ?? '').trim();
    if (!text) throw invalid('搜索关键词不能为空。');
    const limit = positiveInt(options.limit, 'limit', { min: 1, max: 500 });
    const client = platform.client();
    const [rawContacts, groups] = await Promise.all([client.contacts(), client.contactGroups()]);
    const names = new Map(groups.map(group => [group.id, group.name]));
    const lower = text.toLowerCase();
    const matched = rawContacts
      .filter(contact => [
        contact.name, contact.email, ...contact.emails, contact.mobile, contact.org, contact.title, contact.note,
      ].some(value => typeof value === 'string' && value.toLowerCase().includes(lower)))
      .map(contact => ({ ...contact, group_names: contact.groups.map(id => names.get(id) || id) }));
    return { keyword: text, total: matched.length, contacts: matched.slice(0, limit) };
  }, renderContacts);

  query(contacts.command('groups').description('列出联系人分组'), async () => {
    const client = platform.client();
    const [groups, contacts] = await Promise.all([client.contactGroups(), client.contacts()]);
    const counts = new Map();
    for (const contact of contacts) {
      for (const id of contact.groups) counts.set(id, (counts.get(id) || 0) + 1);
    }
    return { groups: groups.map(group => ({ ...group, count: counts.get(group.id) || 0 })) };
  }, data => table(data.groups, ['id', 'name', 'count']));

  action.remote(contacts.command('add').description('添加联系人')
    .option('--name <name>', '姓名')
    .option('--email <address>', '邮箱地址')
    .option('--mobile <phone>', '手机号')
    .option('--org <org>', '单位')
    .option('--title <title>', '职位')
    .option('--note <note>', '备注')
    .option('--group <group>', '分组名称或 ID，可重复或逗号分隔', collectValues, [])
    .option('--dry-run', '仅预览，不添加')
    .option('--yes', '确认添加'), async options => {
    const name = String(options.name ?? '').trim();
    const email = String(options.email ?? '').trim();
    if (!name || name.length > 200) throw invalid('联系人姓名不能为空且不超过 200 字符。');
    if (!ADDRESS.test(email) || email.length > 254) throw invalid('联系人邮箱格式无效。');
    const mobile = String(options.mobile ?? '').trim();
    const org = String(options.org ?? '').trim();
    const title = String(options.title ?? '').trim();
    const note = String(options.note ?? '').trim();
    if (mobile.length > 64) throw invalid('手机号过长。');
    if (org.length > 200) throw invalid('单位过长。');
    if (title.length > 200) throw invalid('职位过长。');
    if (note.length > 2000) throw invalid('备注过长。');
    const groupRefs = [...new Set(options.group.map(item => String(item).trim()).filter(Boolean))];
    if (options.dryRun) {
      return { dry_run: true, name, email, mobile, org, title, note, groups: groupRefs };
    }
    const client = platform.client();
    const resolved = groupRefs.length ? await client.resolveContactGroups(groupRefs) : [];
    const groupIds = resolved.map(group => group.id);
    await confirm(terminal, options, `确认添加联系人 ${name} <${email}>？`);
    const result = await client.addContact({ name, email, mobile, org, title, note, groups: groupIds });
    return { dry_run: false, ...result };
  }, renderContactAdd);

  action.remote(contacts.command('delete <ids...>').description('删除联系人')
    .option('--dry-run', '仅预览，不删除')
    .option('--yes', '确认删除'), async (options, ids) => {
    const list = [...new Set(ids.map(id => String(id).trim()).filter(Boolean))];
    if (!list.length) throw invalid('至少需要一个联系人 ID。');
    if (list.length > 100 || list.some(id => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) throw invalid('联系人 ID 格式无效。');
    if (options.dryRun) return { dry_run: true, deleted: 0, ids: list };
    await confirm(terminal, options, `确认删除联系人 ${list.join(', ')}？`);
    return { dry_run: false, ...(await platform.client().deleteContacts(list)) };
  }, data => data.dry_run ? `仅预览；未删除联系人：${data.ids.join(', ')}` : `已删除 ${data.deleted} 位联系人。`);
}

module.exports = { registerMail };
