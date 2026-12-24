'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');
const { MAIL_ORIGIN, createState } = require('../src/platforms/mail/session');

const IDENTITY = 'https://ca.csu.edu.cn';
const SERVICE = `${MAIL_ORIGIN}/coremail/cmcu_addon/sso.jsp`;
const LOGIN_URL = `${IDENTITY}/authserver/login?service=${encodeURIComponent(SERVICE)}`;
const fakeSession = {
  schema_version: 1,
  base_url: MAIL_ORIGIN,
  cookies: [
    { name: 'Coremail', value: 'mock-coremail', domain: 'mail.csu.edu.cn', path: '/' },
    { name: 'Coremail.sid', value: 'mock-sid-123', domain: 'mail.csu.edu.cn', path: '/' },
  ],
};
const GRADUATION = {
  code: 'S_OK',
  var: { email: 'student@csu.edu.cn', name: '测试学生', uid: '#0#U' },
};
const folders = {
  code: 'S_OK',
  var: [
    { id: 1, name: '收件箱', flags: { system: true }, stats: { messageCount: 2, unreadMessageCount: 1 } },
    { id: 3, name: '已发送', flags: { system: true }, stats: { messageCount: 1, unreadMessageCount: 0 } },
  ],
};
const messageRow = (id, extra = {}) => ({
  id,
  fid: 1,
  from: '"老师" <teacher@csu.edu.cn>',
  to: 'student@csu.edu.cn',
  subject: '课程通知',
  receivedDate: '2026-12-22 10:00:00',
  flags: { read: false, attached: false },
  summary: '摘要',
  ...extra,
});

function response(body, { status = 200, headers = {} } = {}) {
  return new Response(body, { status, headers });
}

function jsonResponse(data) {
  return response(JSON.stringify(data), { headers: { 'Content-Type': 'text/x-json' } });
}

function redirect(location, { cookies = [] } = {}) {
  const headers = new Headers({ Location: location });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

function tempDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-mail-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function harness(context, handler, { session = fakeSession, saved = null } = {}) {
  const directory = tempDirectory(context);
  const state = createState(directory);
  if (session) state.saveSession(session);
  const requests = [];
  let stored = saved;
  const credentialStore = {
    supported: true,
    get: () => stored,
    save(value) { stored = value; },
    clear() { const found = stored !== null; stored = null; return found; },
  };
  async function invoke(args) {
    let stdout = '';
    let stderr = '';
    const exit = await run(args, {
      env: { CSUCLI_DATA_DIR: directory },
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } },
      fetchImpl: async (url, options) => {
        requests.push({ url, options });
        return handler(url, options, requests.length);
      },
      credentialStore,
      io: { interactive: false },
      now: () => new Date('2026-12-22T12:00:00Z'),
    });
    return { exit, stdout, stderr, payload: stdout ? JSON.parse(stdout) : null };
  }
  return { invoke, requests, state, directory };
}

test('mail login follows CAS to Coremail and saves only mail session cookies', async context => {
  const app = harness(context, async (url, options) => {
    if (url.href === SERVICE) return redirect(LOGIN_URL);
    if (url.pathname === '/authserver/login' && options.method === 'POST') {
      assert.equal(options.body.get('username'), 'student');
      assert.ok(options.body.get('password'));
      assert.notEqual(options.body.get('password'), 'raw-password');
      return redirect(`${SERVICE}?ticket=ST-1`, {
        cookies: ['CASTGC=castgc-value; Path=/; Secure; HttpOnly'],
      });
    }
    if (url.href === LOGIN_URL) {
      return response(`<html><form id="pwdFromId" action="/authserver/login">
        <input name="username"><input name="password"><input name="captcha">
        <input id="pwdEncryptSalt" value="0011223344556677"><input name="execution" value="e1">
      </form></html>`, {
        headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'JSESSIONID=identity-session; Path=/; Secure; HttpOnly' },
      });
    }
    if (url.pathname === '/authserver/checkNeedCaptcha.htl') {
      return response('{"isNeed":false}', { headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.href === `${SERVICE}?ticket=ST-1`) {
      return redirect(`${MAIL_ORIGIN}/coremail/main.jsp?sid=mock-sid-123`);
    }
    if (url.href === `${MAIL_ORIGIN}/coremail/main.jsp?sid=mock-sid-123`) {
      return redirect(`${MAIL_ORIGIN}/coremail/XT5/index.jsp?sid=mock-sid-123`, {
        cookies: ['Coremail=mock-coremail; Path=/; HttpOnly'],
      });
    }
    if (url.href === `${MAIL_ORIGIN}/coremail/XT5/index.jsp?sid=mock-sid-123`) {
      return response('<html>mail</html>', {
        headers: {
          'Content-Type': 'text/html',
          'Set-Cookie': 'Coremail.sid=mock-sid-123; Path=/; HttpOnly',
        },
      });
    }
    if (url.pathname === '/coremail/s/json' && url.searchParams.get('func') === 'user:getAttrs') {
      return response(JSON.stringify(GRADUATION), { headers: { 'Content-Type': 'text/x-json' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  }, { session: null, saved: { username: 'student', password: 'raw-password' } });

  const result = await app.invoke(['--json', 'mail', 'login']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.email, 'student@csu.edu.cn');
  assert.equal(result.payload.data.reused_session, false);
  assert.equal(app.requests.filter(request => request.url.origin === IDENTITY).length, 3);
  const session = app.state.session();
  assert.deepEqual(session.cookies.map(cookie => cookie.name).sort(), ['Coremail', 'Coremail.sid']);
  assert.ok(!JSON.stringify(session).includes('identity-session'));
  assert.ok(!JSON.stringify(session).includes('castgc-value'));
});

test('mail login reports extra verification without submitting an updated password', async context => {
  let submitted = false;
  const app = harness(context, async (url, options) => {
    if (url.href === SERVICE) return redirect(LOGIN_URL);
    if (url.pathname === '/authserver/login' && options.method === 'POST') {
      submitted = true;
      return redirect(LOGIN_URL);
    }
    if (url.href === LOGIN_URL) {
      if (submitted) {
        return response('<html><div id="showErrorTip">新设备登录需要手机验证</div></html>', {
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return response(`<html><form id="pwdFromId" action="/authserver/login">
        <input name="username"><input name="password"><input id="pwdEncryptSalt" value="0011223344556677">
      </form></html>`, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/authserver/checkNeedCaptcha.htl') {
      return response('{"isNeed":false}', { headers: { 'Content-Type': 'text/plain' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  }, { session: null, saved: { username: 'student', password: 'raw-password' } });

  const result = await app.invoke(['--json', 'mail', 'login']);
  assert.equal(result.exit, 4);
  assert.equal(result.payload.error.code, 'AUTH_BROWSER_REQUIRED');
  assert.equal(result.payload.error.action_url, `${IDENTITY}/authserver/login`);
});

test('mail folders and list resolve names and preserve unread filtering', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/coremail/XT5/jsp/mail.jsp' && url.searchParams.get('func') === 'getAllFolders') {
      return response(JSON.stringify(folders), { headers: { 'Content-Type': 'text/x-json' } });
    }
    if (url.pathname === '/coremail/s/json' && url.searchParams.get('func') === 'mbox:listMessages') {
      const body = JSON.parse(options.body);
      assert.equal(body.fid, 3);
      assert.deepEqual(body.filterFlags, { read: false });
      return response(JSON.stringify({ code: 'S_OK', total: 1, var: [messageRow('3:m1')] }), {
        headers: { 'Content-Type': 'text/x-json' },
      });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const listed = await app.invoke(['--json', 'mail', 'folders']);
  assert.equal(listed.exit, 0);
  assert.deepEqual(listed.payload.data.folders.map(folder => [folder.id, folder.total, folder.unread]), [[1, 2, 1], [3, 1, 0]]);

  const result = await app.invoke(['--json', 'mail', 'list', '--folder', '已发送', '--limit', '5', '--unread']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.folder.id, 3);
  assert.equal(result.payload.data.messages[0].id, '3:m1');
  assert.equal(result.payload.data.messages[0].read, false);
});

test('mail search, read, attachment saving and expired-session errors are normalized', async context => {
  const attachment = Buffer.from('%PDF-1.4 example');
  const boundary = '----csucli-test-boundary';
  const raw = [
    'From: "老师" <teacher@csu.edu.cn>',
    'To: student@csu.edu.cn',
    `Subject: =?UTF-8?B?${Buffer.from('测试附件').toString('base64')}?=`,
    'Date: Tue, 22 Dec 2026 12:00:00 +0800',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    '邮件正文',
    `--${boundary}`,
    'Content-Type: application/pdf; name="作业.pdf"',
    'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="作业.pdf"',
    '',
    attachment.toString('base64'),
    `--${boundary}--`,
    '',
  ].join('\r\n');
  let expire = false;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/coremail/XT5/jsp/mail.jsp' && url.searchParams.get('func') === 'searchMessages') {
      assert.equal(url.searchParams.get('sid'), 'mock-sid-123');
      assert.equal(options.headers.get('Cookie'), 'Coremail=mock-coremail; Coremail.sid=mock-sid-123');
      assert.match(options.body, /pattern=/);
      return response(JSON.stringify({ code: 'S_OK', total: 1, var: [messageRow('1:search-1')] }), {
        headers: { 'Content-Type': 'text/x-json' },
      });
    }
    if (url.pathname === '/coremail/s/json' && url.searchParams.get('func') === 'mbox:getMessageData') {
      if (expire) {
        return response(JSON.stringify({ code: 'FA_INVALID_SESSION' }), {
          status: 202, headers: { 'Content-Type': 'text/x-json' },
        });
      }
      assert.equal(url.searchParams.get('mid'), '1:m1');
      return response(raw, { headers: { 'Content-Type': 'message/rfc822' } });
    }
    if (url.pathname === '/coremail/s/json' && url.searchParams.get('func') === 'mbox:listMessages') {
      return response(JSON.stringify({ code: 'FA_INVALID_SESSION' }), {
        status: 202, headers: { 'Content-Type': 'text/x-json' },
      });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const searched = await app.invoke(['--json', 'mail', 'search', '通知', '--limit', '2']);
  assert.equal(searched.exit, 0);
  assert.equal(searched.payload.data.keyword, '通知');
  assert.equal(searched.payload.data.messages[0].id, '1:search-1');

  const attachmentDir = path.join(app.directory, 'attachments-out');
  const read = await app.invoke(['--json', 'mail', 'read', '1:m1', '--save-attachments', attachmentDir]);
  assert.equal(read.exit, 0);
  assert.equal(read.payload.data.subject, '测试附件');
  assert.equal(read.payload.data.text.trim(), '邮件正文');
  assert.equal(read.payload.data.attachments[0].content_type, 'application/pdf');
  assert.equal(read.payload.data.saved_attachments.length, 1);
  assert.equal(fs.readFileSync(read.payload.data.saved_attachments[0].path, 'utf8'), '%PDF-1.4 example');

  expire = true;
  const expired = await app.invoke(['--json', 'mail', 'read', '1:m1']);
  assert.equal(expired.exit, 4);
  assert.equal(expired.payload.error.code, 'AUTH_EXPIRED');
  const listExpired = await app.invoke(['--json', 'mail', 'list']);
  assert.equal(listExpired.exit, 4);
  assert.equal(listExpired.payload.error.code, 'AUTH_EXPIRED');
});

test('mail send requires confirmation and delivers through compose session', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/coremail/s/json' && url.searchParams.get('func') === 'user:getAttrs') {
      return response(JSON.stringify(GRADUATION), { headers: { 'Content-Type': 'text/x-json' } });
    }
    if (url.pathname === '/coremail/common/mbox/compose.jsp') {
      const payload = JSON.parse(options.body);
      if (payload.stringifyScheduleDate) {
        return response(JSON.stringify({ code: 'S_OK', var: 'compose-1' }), { headers: { 'Content-Type': 'text/x-json' } });
      }
      assert.equal(payload.action, 'deliver');
      assert.equal(payload.id, 'compose-1');
      assert.deepEqual(payload.attrs.to, ['teacher@csu.edu.cn']);
      assert.equal(payload.attrs.subject, '作业');
      assert.equal(payload.attrs.content, '正文');
      assert.equal(payload.attrs.account, 'student@csu.edu.cn');
      return response(JSON.stringify({
        code: 'S_OK', var: { id: 'compose-1' }, savedSent: { msid: 2, mid: 'saved-1' },
      }), { headers: { 'Content-Type': 'text/x-json' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const dry = await app.invoke(['--json', 'mail', 'send', '--to', 'teacher@csu.edu.cn', '--subject', '作业', '--body', '正文', '--dry-run']);
  assert.equal(dry.exit, 0);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(app.requests.length, 0);

  const blocked = await app.invoke(['--json', 'mail', 'send', '--to', 'teacher@csu.edu.cn', '--subject', '作业', '--body', '正文']);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(app.requests.length, 0);

  const sent = await app.invoke(['--json', 'mail', 'send', '--to', 'teacher@csu.edu.cn', '--subject', '作业', '--body', '正文', '--yes']);
  assert.equal(sent.exit, 0);
  assert.equal(sent.payload.data.sent, true);
  assert.equal(sent.payload.data.saved_sent, true);
  assert.equal(sent.payload.data.from, 'student@csu.edu.cn');
});

test('auth status verifies the mail provider without exposing profile details beyond email', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/coremail/s/json' && url.searchParams.get('func') === 'user:getAttrs') {
      return response(JSON.stringify(GRADUATION), { headers: { 'Content-Type': 'text/x-json' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });
  const result = await app.invoke(['--json', 'auth', 'status', '--platform', 'mail', '--verify']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.platform, 'mail');
  assert.equal(result.payload.data.verified, true);
  assert.equal(result.payload.data.email, 'student@csu.edu.cn');
  assert.doesNotMatch(result.stdout, /测试学生/);
});

test('mail contacts list, search, groups, add and delete are normalized with confirmation', async context => {
  const contacts = [
    {
      id: '0', FN: '张三', 'EMAIL;PREF': 'zhangsan@csu.edu.cn',
      'TEL;CELL;VOICE': '10000000101', groups: ['FRIENDS', 'VIP'],
    },
    { id: '1', FN: null, 'EMAIL;PREF': 'auto@example.com', groups: [] },
  ];
  let createdBody = null;
  let deletedIds = null;
  const app = harness(context, async (url, options) => {
    if (url.pathname !== '/coremail/s/json') throw new Error(`Unexpected request: ${url.href}`);
    const func = url.searchParams.get('func');
    const body = options.body ? JSON.parse(options.body) : {};
    if (func === 'pab:searchContacts') return jsonResponse({ code: 'S_OK', var: contacts });
    if (func === 'pab:getAllGroups') {
      return jsonResponse({
        code: 'S_OK',
        var: [{ id: 'FRIENDS', name: '朋友' }, { id: 'VIP', name: '重要联系人' }],
      });
    }
    if (func === 'pab:createContacts') {
      createdBody = body;
      const item = body.items[0];
      return jsonResponse({
        code: 'S_OK',
        var: [{ action: 'added', item: { id: '5', FN: item.FN, 'EMAIL;PREF': item['EMAIL;PREF'], groups: item.groups } }],
      });
    }
    if (func === 'pab:deleteContacts') {
      deletedIds = body.ids;
      return jsonResponse({ code: 'S_OK' });
    }
    throw new Error(`Unexpected func: ${func}`);
  });

  const listed = await app.invoke(['--json', 'mail', 'contacts', 'list']);
  assert.equal(listed.exit, 0);
  assert.equal(listed.payload.data.total, 2);
  assert.equal(listed.payload.data.contacts[0].name, '张三');
  assert.equal(listed.payload.data.contacts[0].email, 'zhangsan@csu.edu.cn');
  assert.deepEqual(listed.payload.data.contacts[0].group_names, ['朋友', '重要联系人']);
  assert.equal(listed.payload.data.contacts[1].name, '');

  const filtered = await app.invoke(['--json', 'mail', 'contacts', 'list', '--group', '朋友']);
  assert.equal(filtered.payload.data.total, 1);
  assert.equal(filtered.payload.data.group.id, 'FRIENDS');
  assert.equal(filtered.payload.data.contacts[0].id, '0');

  const searched = await app.invoke(['--json', 'mail', 'contacts', 'search', '张']);
  assert.equal(searched.exit, 0);
  assert.equal(searched.payload.data.total, 1);
  assert.equal(searched.payload.data.keyword, '张');

  const groups = await app.invoke(['--json', 'mail', 'contacts', 'groups']);
  assert.deepEqual(groups.payload.data.groups, [
    { id: 'FRIENDS', name: '朋友', count: 1 },
    { id: 'VIP', name: '重要联系人', count: 1 },
  ]);

  const dry = await app.invoke([
    '--json', 'mail', 'contacts', 'add', '--name', '李四', '--email', 'lisi@csu.edu.cn',
    '--mobile', '10000000102', '--group', '朋友', '--dry-run',
  ]);
  assert.equal(dry.exit, 0);
  assert.equal(dry.payload.data.dry_run, true);
  assert.deepEqual(dry.payload.data.groups, ['朋友']);
  assert.equal(createdBody, null);

  const blocked = await app.invoke([
    '--json', 'mail', 'contacts', 'add', '--name', '李四', '--email', 'lisi@csu.edu.cn', '--group', '朋友',
  ]);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(createdBody, null);

  const added = await app.invoke([
    '--json', 'mail', 'contacts', 'add', '--name', '李四', '--email', 'lisi@csu.edu.cn',
    '--mobile', '10000000102', '--org', '中南大学', '--group', '朋友', '--yes',
  ]);
  assert.equal(added.exit, 0);
  assert.equal(added.payload.data.added, true);
  assert.equal(added.payload.data.id, '5');
  assert.equal(createdBody.items[0].FN, '李四');
  assert.equal(createdBody.items[0]['EMAIL;PREF'], 'lisi@csu.edu.cn');
  assert.equal(createdBody.items[0]['TEL;CELL;VOICE'], '10000000102');
  assert.equal(createdBody.items[0].ORGNAME, '中南大学');
  assert.deepEqual(createdBody.items[0].groups, ['FRIENDS']);

  const deleteDry = await app.invoke(['--json', 'mail', 'contacts', 'delete', '5', '--dry-run']);
  assert.equal(deleteDry.exit, 0);
  assert.equal(deleteDry.payload.data.dry_run, true);
  assert.equal(deletedIds, null);

  const deleteBlocked = await app.invoke(['--json', 'mail', 'contacts', 'delete', '5']);
  assert.equal(deleteBlocked.exit, 2);
  assert.equal(deleteBlocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(deletedIds, null);

  const deleted = await app.invoke(['--json', 'mail', 'contacts', 'delete', '5', '--yes']);
  assert.equal(deleted.exit, 0);
  assert.equal(deleted.payload.data.deleted, 1);
  assert.deepEqual(deleted.payload.data.ids, ['5']);
  assert.deepEqual(deletedIds, ['5']);
});
