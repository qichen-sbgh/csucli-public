'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { simpleParser } = require('mailparser');
const { CommandError, invalid, object } = require('../../core/errors');
const { discardBody } = require('../../core/http');
const { MAIL_ORIGIN } = require('./session');

const MAIL_BASE = `${MAIL_ORIGIN}/coremail`;
const MAX_MID = 512;
const MAX_BODY_FILE = 2 * 1024 * 1024;
const CONTACT_ATTRS = ['id', 'groups', 'FN', 'EMAIL;PREF', 'EMAIL;#1', 'EMAIL;#2', 'EMAIL;#3', 'TEL;CELL;VOICE', 'ORGNAME', 'TITLE', 'NOTE'];
const CONTACT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const AUTH_CODES = new Set(['FA_INVALID_SESSION', 'FA_INVALID_SID', 'FA_SESSION_EXPIRED', 'FA_NO_LOGIN', 'FA_AUTH_FAILED']);
const DENIED_CODES = new Set(['FA_FORBIDDEN', 'FA_NO_PERMISSION', 'FA_ACCESS_DENIED']);
const NOT_FOUND_CODES = new Set(['FA_MAIL_NOT_FOUND', 'FA_ID_NOT_FOUND', 'FA_FOLDER_NOT_FOUND', 'FA_NOT_FOUND']);

function contentType(response) {
  return (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
}

function upstreamError(httpStatus, code) {
  if (httpStatus === 401 || AUTH_CODES.has(code)) {
    return new CommandError('AUTH_EXPIRED', '邮箱会话已失效，请运行 csucli mail login 重新登录。', { exit: 4, status: httpStatus });
  }
  if (httpStatus === 404 || NOT_FOUND_CODES.has(code)) {
    return new CommandError('NOT_FOUND', '未找到指定的邮件或文件夹。', { exit: 3, status: httpStatus });
  }
  if (httpStatus === 429) return new CommandError('RATE_LIMITED', '邮箱请求过于频繁，请稍后再试。', { status: httpStatus });
  if (httpStatus === 403 || DENIED_CODES.has(code)) {
    return new CommandError('ACCESS_DENIED', '当前账号无权执行该操作。', { exit: 4, status: httpStatus });
  }
  if (httpStatus >= 500) return new CommandError('UPSTREAM_ERROR', '邮箱服务暂时不可用。', { status: httpStatus });
  return new CommandError('UPSTREAM_ERROR', '邮箱服务未接受请求。', { status: httpStatus });
}

function messageRow(entry) {
  if (!object(entry) || typeof entry.id !== 'string' || !entry.id) return null;
  const date = typeof entry.receivedDate === 'string' ? entry.receivedDate
    : typeof entry.sentDate === 'string' ? entry.sentDate : null;
  return {
    id: entry.id,
    folder_id: Number.isSafeInteger(entry.fid) ? entry.fid : null,
    subject: typeof entry.subject === 'string' ? entry.subject : '',
    from: typeof entry.from === 'string' ? entry.from : '',
    to: typeof entry.to === 'string' ? entry.to : '',
    date,
    read: entry.flags?.read === true,
    has_attachments: entry.flags?.attached === true,
    summary: typeof entry.summary === 'string' ? entry.summary : '',
  };
}

function contactRow(entry) {
  if (!object(entry) || !['string', 'number'].includes(typeof entry.id)) return null;
  const id = String(entry.id);
  if (!CONTACT_ID.test(id)) return null;
  const emails = ['EMAIL;PREF', 'EMAIL;#1', 'EMAIL;#2', 'EMAIL;#3']
    .map(key => entry[key])
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim());
  const uniqueEmails = [...new Set(emails)];
  return {
    id,
    name: typeof entry.FN === 'string' ? entry.FN : '',
    email: uniqueEmails[0] ?? '',
    emails: uniqueEmails,
    mobile: typeof entry['TEL;CELL;VOICE'] === 'string' ? entry['TEL;CELL;VOICE'] : '',
    org: typeof entry.ORGNAME === 'string' ? entry.ORGNAME : '',
    title: typeof entry.TITLE === 'string' ? entry.TITLE : '',
    note: typeof entry.NOTE === 'string' ? entry.NOTE : '',
    groups: Array.isArray(entry.groups) ? entry.groups.filter(group => typeof group === 'string' && group) : [],
  };
}

function groupRow(entry) {
  if (!object(entry) || typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string') return null;
  return { id: entry.id, name: entry.name };
}

function addresses(value) {
  const list = Array.isArray(value?.value) ? value.value : [];
  return list.filter(object).map(item => ({
    name: typeof item.name === 'string' ? item.name : '',
    address: typeof item.address === 'string' ? item.address : '',
  }));
}

function safeFilename(name, index) {
  const base = path.basename(String(name || `attachment-${index + 1}`))
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return (base || `attachment-${index + 1}`).slice(0, 120);
}

async function writeUnique(directory, baseName, content) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const name = attempt === 0 ? baseName : baseName.replace(/(\.[^.]+)?$/, `-${attempt + 1}$1`);
    try {
      const file = path.join(directory, name);
      await fs.writeFile(file, content, { flag: 'wx', mode: 0o600 });
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw new CommandError('ATTACHMENT_WRITE_FAILED', '无法保存邮件附件。');
    }
  }
  throw new CommandError('ATTACHMENT_WRITE_FAILED', '无法保存邮件附件。');
}

function validMid(value) {
  const text = String(value ?? '').trim();
  if (!text || text.length > MAX_MID || !/^[\x21-\x7e]+$/.test(text)) {
    throw invalid('邮件 ID 格式无效。');
  }
  return text;
}

class MailClient {
  constructor(request, session) {
    this.request = request;
    this.session = session;
    const sid = session.cookies.find(cookie => cookie.name === 'Coremail.sid');
    this.sid = sid.value;
  }

  headers(extra = {}) {
    return new Headers({
      Cookie: this.session.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; '),
      Accept: 'text/x-json',
      Referer: `${MAIL_BASE}/XT5/index.jsp?sid=${encodeURIComponent(this.sid)}`,
      ...extra,
    });
  }

  async raw(url, options = {}) {
    const response = await this.request(url, { ...options, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      await discardBody(response);
      throw new CommandError('UPSTREAM_REDIRECT_BLOCKED', '邮箱服务返回了意外跳转，已停止请求。');
    }
    return response;
  }

  async envelope(response, text) {
    const body = text ?? await response.text();
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回预期的数据。');
    }
    if (object(payload) && payload.code === 'S_OK') return payload;
    const code = object(payload) ? payload.code ?? payload.errorCode : null;
    if (object(payload) && payload.result === 'ok') return { ...payload, var: payload.var ?? null };
    throw upstreamError(response.status, code);
  }

  async api(func, { data, form, query = {}, path: requestPath = '/coremail/s/json' } = {}) {
    const url = new URL(`${MAIL_ORIGIN}${requestPath}`);
    url.searchParams.set('func', func);
    url.searchParams.set('sid', this.sid);
    for (const [key, value] of Object.entries(query)) {
      if (value != null) url.searchParams.set(key, String(value));
    }
    const headers = this.headers();
    let body;
    if (form !== undefined) {
      headers.set('Content-Type', 'application/x-www-form-urlencoded; charset=UTF-8');
      body = form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString();
    } else if (data !== undefined) {
      headers.set('Content-Type', 'text/x-json; charset=UTF-8');
      body = JSON.stringify(data);
    }
    const response = await this.raw(url, { method: 'POST', headers, body });
    return this.envelope(response);
  }

  async composePost(payload) {
    const url = new URL(`${MAIL_ORIGIN}/coremail/common/mbox/compose.jsp`);
    url.searchParams.set('sid', this.sid);
    url.searchParams.set('isUserConfirmed', 'true');
    url.searchParams.set('stringifyScheduleDate', 'null');
    const response = await this.raw(url, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'text/x-json; charset=UTF-8' }),
      body: JSON.stringify(payload),
    });
    return this.envelope(response);
  }

  async profile() {
    const payload = await this.api('user:getAttrs', {
      data: { attrIds: ['email', 'name', 'uid', 'true_name'], optionalAttrIds: ['mobile', 'gender', 'department'] },
    });
    const data = object(payload.var);
    if (!data || typeof data.email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(data.email)) {
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回有效的账号信息。');
    }
    return {
      email: data.email,
      name: typeof data.name === 'string' ? data.name : '',
      uid: typeof data.uid === 'string' ? data.uid : '',
    };
  }

  async folders() {
    const payload = await this.api('getAllFolders', {
      path: '/coremail/XT5/jsp/mail.jsp',
      form: { stats: 'true', threads: 'false' },
    });
    if (!Array.isArray(payload.var)) {
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回文件夹列表。');
    }
    return payload.var.filter(object).flatMap(folder => {
      if (!Number.isSafeInteger(folder.id) || typeof folder.name !== 'string') return [];
      return [{
        id: folder.id,
        name: folder.name,
        total: Number.isSafeInteger(folder.stats?.messageCount) ? folder.stats.messageCount : 0,
        unread: Number.isSafeInteger(folder.stats?.unreadMessageCount) ? folder.stats.unreadMessageCount : 0,
        system: folder.flags?.system === true,
      }];
    });
  }

  async resolveFolder(reference = 'inbox') {
    const text = String(reference ?? 'inbox').trim();
    if (!text || /^(?:inbox|收件箱)$/i.test(text)) return { id: 1, name: '收件箱' };
    const folders = await this.folders();
    if (/^-?\d+$/.test(text)) {
      const id = Number(text);
      const found = folders.find(folder => folder.id === id);
      return { id, name: found?.name ?? null };
    }
    const found = folders.find(folder => folder.name === text) ||
      folders.find(folder => folder.name.toLowerCase() === text.toLowerCase());
    if (!found) throw new CommandError('NOT_FOUND', `未找到文件夹：${text}`, { exit: 3 });
    return { id: found.id, name: found.name };
  }

  async list({ folderId = 1, start = 0, limit = 20, unread = false } = {}) {
    const data = {
      fid: folderId, start, limit, mode: 'count', order: 'receivedDate', desc: true,
      returnTotal: true, summaryWindowSize: limit, skipLockedFolders: folderId < 0,
    };
    if (unread) data.filterFlags = { read: false };
    const payload = await this.api('mbox:listMessages', { data });
    if (!Array.isArray(payload.var)) {
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回邮件列表。');
    }
    return {
      messages: payload.var.map(messageRow).filter(Boolean),
      total: Number.isSafeInteger(payload.total) ? payload.total : payload.var.length,
    };
  }

  async search(keyword, { start = 0, limit = 20 } = {}) {
    const text = String(keyword ?? '').trim();
    if (!text) throw invalid('搜索关键词不能为空。');
    const payload = await this.api('searchMessages', {
      path: '/coremail/XT5/jsp/mail.jsp',
      form: { start: String(start), limit: String(limit), pattern: text, refresh: '1' },
    });
    if (!Array.isArray(payload.var)) {
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回搜索结果。');
    }
    return {
      messages: payload.var.map(messageRow).filter(Boolean),
      total: Number.isSafeInteger(payload.total) ? payload.total : payload.var.length,
    };
  }

  async read(mid, { includeRaw = false, saveAttachmentsDir } = {}) {
    const id = validMid(mid);
    const url = new URL(`${MAIL_ORIGIN}/coremail/s/json`);
    url.searchParams.set('func', 'mbox:getMessageData');
    url.searchParams.set('sid', this.sid);
    url.searchParams.set('mid', id);
    const response = await this.raw(url, { method: 'GET', headers: this.headers({ Accept: 'text/x-json, message/rfc822, text/plain' }) });
    const type = contentType(response);
    if (type.includes('json')) {
      await this.envelope(response);
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回预期的邮件内容。');
    }
    if (!response.ok) {
      await discardBody(response);
      throw upstreamError(response.status, null);
    }
    const raw = await response.text();
    let parsed;
    try {
      parsed = await simpleParser(raw);
    } catch {
      throw new CommandError('UPSTREAM_RESPONSE', '无法解析邮件内容。');
    }
    const attachments = (Array.isArray(parsed.attachments) ? parsed.attachments : []).map((attachment, index) => ({
      index: index + 1,
      filename: safeFilename(attachment.filename, index),
      content_type: attachment.contentType || 'application/octet-stream',
      size: Number.isSafeInteger(attachment.size) ? attachment.size : (attachment.content?.length ?? 0),
    }));
    const savedAttachments = [];
    if (saveAttachmentsDir !== undefined) {
      const directory = path.resolve(String(saveAttachmentsDir));
      try {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      } catch {
        throw new CommandError('ATTACHMENT_WRITE_FAILED', '无法创建附件保存目录。');
      }
      const source = Array.isArray(parsed.attachments) ? parsed.attachments : [];
      for (let index = 0; index < source.length; index += 1) {
        const content = source[index]?.content;
        if (!Buffer.isBuffer(content)) continue;
        const base = `${index + 1}-${safeFilename(source[index].filename, index)}`;
        const file = await writeUnique(directory, base, content);
        savedAttachments.push({ index: index + 1, filename: attachments[index].filename, path: file, size: content.length });
      }
    }
    return {
      id,
      subject: typeof parsed.subject === 'string' ? parsed.subject : '',
      from: addresses(parsed.from),
      to: addresses(parsed.to),
      cc: addresses(parsed.cc),
      bcc: addresses(parsed.bcc),
      date: parsed.date instanceof Date && !Number.isNaN(parsed.date.valueOf()) ? parsed.date.toISOString() : null,
      message_id: typeof parsed.messageId === 'string' ? parsed.messageId : null,
      text: typeof parsed.text === 'string' ? parsed.text : '',
      html: typeof parsed.html === 'string' ? parsed.html : '',
      attachments,
      saved_attachments: savedAttachments,
      ...(includeRaw ? { raw } : {}),
    };
  }

  async send({ to, cc = [], bcc = [], subject = '', body = '', html = false }) {
    if (!Array.isArray(to) || !to.length) throw invalid('至少需要一个收件人。');
    if (to.length > 100 || cc.length > 100 || bcc.length > 100) throw invalid('收件人数量过多。');
    if (typeof subject !== 'string' || subject.length > 500) throw invalid('邮件主题过长。');
    if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BODY_FILE) throw invalid('邮件正文过长。');
    const profile = await this.profile();
    const init = await this.composePost({ stringifyScheduleDate: true });
    const composeId = typeof init.var === 'string' ? init.var : object(init.var)?.id;
    if (typeof composeId !== 'string' || !composeId) {
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回发信会话。');
    }
    const attrs = { account: profile.email, to, subject, content: body, isHtml: Boolean(html) };
    if (cc.length) attrs.cc = cc;
    if (bcc.length) attrs.bcc = bcc;
    let result;
    try {
      result = await this.composePost({
        action: 'deliver', id: composeId, attrs, returnInfo: true, autosaveHitCounter: true,
      });
    } catch (error) {
      await this.api('mbox:cancelComposes', { data: { ids: [composeId], deleteDraft: true } }).catch(() => {});
      throw error;
    }
    return {
      sent: true,
      compose_id: composeId,
      from: profile.email,
      to,
      cc,
      bcc,
      subject,
      saved_sent: object(result.savedSent) !== null,
    };
  }

  async contactGroups() {
    const payload = await this.api('pab:getAllGroups', { data: {} });
    if (!Array.isArray(payload.var)) {
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回联系人分组。');
    }
    return payload.var.map(groupRow).filter(Boolean);
  }

  async contacts() {
    const payload = await this.api('pab:searchContacts', { data: { returnAttrs: CONTACT_ATTRS, fullPY: true } });
    if (!Array.isArray(payload.var)) {
      throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回联系人列表。');
    }
    return payload.var.map(contactRow).filter(Boolean);
  }

  async resolveContactGroups(references = []) {
    if (!references.length) return [];
    const groups = await this.contactGroups();
    return references.map(reference => {
      const text = String(reference ?? '').trim();
      if (!text) throw invalid('联系人分组不能为空。');
      const found = groups.find(group => group.id === text) ||
        groups.find(group => group.name === text) ||
        groups.find(group => group.name.toLowerCase() === text.toLowerCase());
      if (!found) throw new CommandError('NOT_FOUND', `未找到联系人分组：${text}`, { exit: 3 });
      return found;
    });
  }

  async addContact({ name, email, mobile = '', org = '', title = '', note = '', groups = [] }) {
    const displayName = String(name ?? '').trim();
    if (!displayName || displayName.length > 200) throw invalid('联系人姓名不能为空且不超过 200 字符。');
    const address = String(email ?? '').trim();
    if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(address) || address.length > 254) throw invalid('联系人邮箱格式无效。');
    const clean = (value, limit, label) => {
      const text = String(value ?? '').trim();
      if (text.length > limit) throw invalid(`${label}过长。`);
      return text;
    };
    const item = { FN: displayName, 'EMAIL;PREF': address };
    const mobileText = clean(mobile, 64, '手机号');
    const orgText = clean(org, 200, '单位');
    const titleText = clean(title, 200, '职位');
    const noteText = clean(note, 2000, '备注');
    if (mobileText) item['TEL;CELL;VOICE'] = mobileText;
    if (orgText) item.ORGNAME = orgText;
    if (titleText) item.TITLE = titleText;
    if (noteText) item.NOTE = noteText;
    if (groups.length) item.groups = groups;
    const payload = await this.api('pab:createContacts', {
      data: { items: [item], dontEnforceEmail: false, emailExistsAction: 'ignore', returnItemInfo: true },
    });
    const result = Array.isArray(payload.var) ? object(payload.var[0]) : null;
    const created = object(result?.item);
    const action = typeof result?.action === 'string' ? result.action : null;
    if (!action) throw new CommandError('UPSTREAM_RESPONSE', '邮箱服务未返回添加联系人结果。');
    if (action === 'error' || action === 'failed') {
      throw new CommandError('UPSTREAM_ERROR', '邮箱服务拒绝了该联系人。');
    }
    const id = created?.id == null ? null : String(created.id);
    return {
      added: action === 'added',
      action,
      id,
      name: typeof created?.FN === 'string' ? created.FN : displayName,
      email: typeof created?.['EMAIL;PREF'] === 'string' ? created['EMAIL;PREF'] : address,
      groups,
    };
  }

  async deleteContacts(ids) {
    const list = [...new Set((ids ?? []).map(id => String(id).trim()))];
    if (!list.length) throw invalid('至少需要一个联系人 ID。');
    if (list.length > 100 || list.some(id => !CONTACT_ID.test(id))) throw invalid('联系人 ID 格式无效。');
    await this.api('pab:deleteContacts', { data: { ids: list } });
    return { deleted: list.length, ids: list };
  }

  async logoutRemote() {
    try {
      await this.api('user:logout');
    } catch (error) {
      if (!(error instanceof CommandError) || error.code !== 'AUTH_EXPIRED') throw error;
    }
  }
}

module.exports = { MailClient, MAX_BODY_FILE };
