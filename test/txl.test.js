'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');
const { BASE_URL, createState } = require('../src/platforms/txl/session');

const IDENTITY = 'https://ca.csu.edu.cn';
const CALLBACK = `${BASE_URL}/a_csu/api/cas/index?redirect=${encodeURIComponent(`${BASE_URL}/site/csuPage/txl`)}&from=wap`;
const LOGIN_URL = `${IDENTITY}/authserver/login?service=${encodeURIComponent(CALLBACK)}`;
const TARGET = `${BASE_URL}/site/csuPage/txl`;
const LOGIN_HTML = `<html><body><form id="pwdFromId" action="/authserver/login">
  <input name="username"><input name="password"><input name="captcha">
  <input id="pwdEncryptSalt" value="0011223344556677"><input name="execution" value="e1">
</form></body></html>`;
const fakeSession = {
  schema_version: 1,
  base_url: BASE_URL,
  cookies: [{ name: 'eai-sess', value: 'txl-session', domain: 'wxxy.csu.edu.cn', path: '/' }],
};
const categories = [
  { id: '3', name: '同年级', type: '0', url: '' },
  { id: '4', name: '同专业', type: '0', url: '' },
  { id: '8', name: '常用电话', type: '1', url: `${BASE_URL}/site/officeTel/homePage?id=121` },
];
function person(xgh, overrides = {}) {
  return {
    xgh,
    realname: '张三',
    sex: 1,
    avatar: `https://avatar.example.test/image/${xgh}.png`,
    depart: '计算机学院',
    mobile: `1000000${xgh.slice(-4)}`,
    initials: 'Z',
    role: '本科生',
    role_type: 2,
    url: `${BASE_URL}/site/csuPage/txldetail?xgh=${xgh}&id=3`,
    ...overrides,
  };
}

const people = [
  person('9999700001'),
  person('9999700002', { sex: 2, depart: '自动化学院' }),
  person('9999700003', { role: '研究生', role_type: 1 }),
];
const majorPeople = [
  { ...people[0], url: `${BASE_URL}/site/csuPage/txldetail?xgh=9999700001&id=4` },
  { ...people[1], url: `${BASE_URL}/site/csuPage/txldetail?xgh=9999700002&id=4` },
  person('9999700004', { url: `${BASE_URL}/site/csuPage/txldetail?xgh=9999700004&id=4` }),
];

function expected(record) {
  return {
    student_id: record.xgh,
    name: record.realname,
    sex: record.sex,
    avatar: record.avatar,
    department: record.depart,
    mobile: record.mobile,
    initials: record.initials,
    role: record.role,
    role_type: record.role_type,
    detail_url: record.url,
  };
}

const response = (body, { status = 200, headers = {} } = {}) => new Response(body, { status, headers });
const json = data => Response.json({ e: 0, m: '操作成功', d: data });
const redirect = (location, { cookies = [] } = {}) => {
  const headers = new Headers({ Location: location });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
};

function harness(context, handler, { session = fakeSession, saved = null } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-txl-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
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
      now: () => new Date('2026-12-23T08:00:00Z'),
    });
    return { exit, stdout, stderr, payload: stdout ? JSON.parse(stdout) : null };
  }
  return { invoke, requests, state, directory };
}

function listsRoute() {
  return json({ list: categories, my_card: { realname: 'fixture', avatar: '', url: '' } });
}

function casLoginRoutes({ captcha = false, rejected = false, onPost } = {}) {
  return {
    start: url => {
      if (url.pathname === '/uc/wap/login') return redirect(CALLBACK);
      if (url.pathname === '/a_csu/api/cas/index') {
        if (!url.searchParams.has('ticket')) return redirect(LOGIN_URL);
        return redirect(TARGET, {
          cookies: ['eai-sess=txl-session; Path=/; Secure; HttpOnly', 'UUkey=txl-extra; Path=/; HttpOnly'],
        });
      }
      if (url.href === TARGET) return response('<html>target</html>', { headers: { 'Content-Type': 'text/html' } });
      return null;
    },
    login: (url, options) => {
      if (options.method && options.method !== 'GET') return null;
      if (url.origin === IDENTITY && url.pathname === '/authserver/login' && url.searchParams.has('service')) {
        return response(LOGIN_HTML, {
          headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'JSESSIONID=identity-session; Path=/; Secure; HttpOnly' },
        });
      }
      if (url.pathname === '/authserver/checkNeedCaptcha.htl') {
        return response(JSON.stringify({ isNeed: captcha }), { headers: { 'Content-Type': 'text/plain' } });
      }
      return null;
    },
    post: (url, options) => {
      onPost?.(url, options);
      if (rejected) {
        return response(`<html><body><div id="showErrorTip">用户名或密码错误</div>${LOGIN_HTML}</body></html>`, {
          headers: { 'Content-Type': 'text/html' },
        });
      }
      return redirect(`${CALLBACK}&ticket=ST-1`, {
        cookies: ['CASTGC=castgc-value; Path=/; Secure; HttpOnly'],
      });
    },
  };
}

test('txl login follows CAS and saves only wxxy session cookies', async context => {
  let submitted = false;
  const routes = casLoginRoutes({
    onPost: (url, options) => {
      submitted = true;
      assert.equal(url.origin, IDENTITY);
      assert.equal(options.method, 'POST');
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('username'), 'student');
      assert.ok(form.get('password'));
      assert.notEqual(form.get('password'), 'raw-password');
    },
  });
  const app = harness(context, async (url, options) => {
    const reply = routes.start(url) || routes.login(url, options);
    if (reply) return reply;
    if (url.pathname === '/authserver/login' && options.method === 'POST') return routes.post(url, options);
    if (url.pathname === '/csubook/wap/default/lists') return listsRoute();
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  }, { session: null, saved: { username: 'student', password: 'raw-password' } });

  const result = await app.invoke(['--json', 'txl', 'login']);
  assert.equal(result.exit, 0);
  assert.equal(submitted, true);
  assert.equal(result.payload.data.platform, 'txl');
  assert.equal(result.payload.data.local_session, true);
  assert.equal(result.payload.data.reused_session, false);
  const session = app.state.session();
  assert.deepEqual(session.cookies.map(cookie => cookie.name), ['eai-sess', 'UUkey']);
  assert.ok(!JSON.stringify(session).includes('castgc-value'));
  assert.ok(!JSON.stringify(session).includes('identity-session'));
});

test('txl search queries both student categories, deduplicates and returns all fields', async context => {
  const userRequests = [];
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/csubook/wap/default/lists') return listsRoute();
    if (url.pathname === '/csubook/wap/default/users') {
      const form = new URLSearchParams(options.body);
      userRequests.push(form);
      const records = form.get('id') === '4' ? majorPeople : people;
      return json({ list: { Z: [...records, records[0]] } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const first = await app.invoke(['--json', 'txl', 'search', '张三', '--limit', '2']);
  assert.equal(first.exit, 0);
  assert.deepEqual(first.payload.data, {
    keyword: '张三',
    page: 1,
    limit: 2,
    total: 4,
    students: [expected(people[0]), expected(people[1])],
    has_more: true,
  });
  assert.deepEqual(userRequests.map(form => form.get('id')).sort(), ['3', '4']);
  assert.ok(userRequests.every(form => form.get('keyword') === '张三'));
  assert.ok(userRequests.every(form => !form.has('page') && !form.has('pageSize')));

  const second = await app.invoke(['--json', 'txl', 'search', '张三', '--page', '2', '--limit', '2']);
  assert.equal(second.exit, 0);
  assert.deepEqual(second.payload.data.students, [expected(people[2]), expected(majorPeople[2])]);
  assert.equal(second.payload.data.total, 4);
  assert.equal(second.payload.data.has_more, false);
  assert.ok(second.payload.data.students.every(student => student.mobile.startsWith('1000000')));
  assert.ok(second.payload.data.students.every(student => student.avatar && student.detail_url));
});

test('txl rejects invalid search arguments', async context => {
  const app = harness(context, async url => {
    if (url.pathname === '/csubook/wap/default/lists') return listsRoute();
    throw new Error(`Unexpected request: ${url.href}`);
  });
  for (const args of [
    ['--json', 'txl', 'search', ' '],
    ['--json', 'txl', 'search', '张三', '--page', '0'],
    ['--json', 'txl', 'search', '张三', '--limit', '101'],
  ]) {
    const result = await app.invoke(args);
    assert.equal(result.exit, 2);
    assert.equal(result.payload.error.code, 'INVALID_INPUT');
  }
});

test('txl status stays offline, verifies over HTTP, and expires on login redirects', async context => {
  let expire = false;
  const app = harness(context, async url => {
    if (url.pathname === '/csubook/wap/default/lists') {
      return expire ? redirect(`${BASE_URL}/uc/wap/login?redirect=${encodeURIComponent(TARGET)}`) : listsRoute();
    }
    throw new Error(`Unexpected request: ${url.href}`);
  });
  const offline = await app.invoke(['--json', 'txl', 'status']);
  assert.equal(offline.exit, 0);
  assert.deepEqual(offline.payload.data, { platform: 'txl', local_session: true, session_state: 'cached' });
  assert.equal(app.requests.length, 0);
  const verified = await app.invoke(['--json', 'txl', 'status', '--verify']);
  assert.equal(verified.exit, 0);
  assert.equal(verified.payload.data.session_state, 'verified');
  expire = true;
  const expired = await app.invoke(['--json', 'txl', 'status', '--verify']);
  assert.equal(expired.exit, 4);
  assert.equal(expired.payload.error.code, 'AUTH_EXPIRED');
  const removed = await app.invoke(['--json', 'txl', 'logout']);
  assert.equal(removed.payload.data.removed, true);
  const missing = await app.invoke(['--json', 'txl', 'status']);
  assert.deepEqual(missing.payload.data, { platform: 'txl', local_session: false, session_state: 'missing' });
});

test('txl login handles CAPTCHA and credential rejection without saving a session', async context => {
  let captchaRoutes;
  captchaRoutes = casLoginRoutes({ captcha: true });
  const captchaApp = harness(context, async (url, options) => {
    const reply = captchaRoutes.start(url) || captchaRoutes.login(url, options);
    if (reply) return reply;
    if (url.pathname === '/authserver/login' && options.method === 'POST') {
      assert.fail('must not submit without captcha');
    }
    throw new Error(`Unexpected request: ${url.href}`);
  }, { session: null, saved: { username: 'student', password: 'raw-password' } });
  const captcha = await captchaApp.invoke(['--json', 'txl', 'login']);
  assert.equal(captcha.exit, 4);
  assert.equal(captcha.payload.error.code, 'CAPTCHA_REQUIRED');
  assert.equal(captchaApp.state.session(), null);

  const rejectedRoutes = casLoginRoutes({ rejected: true });
  const rejectedApp = harness(context, async (url, options) => {
    const reply = rejectedRoutes.start(url) || rejectedRoutes.login(url, options);
    if (reply) return reply;
    if (url.pathname === '/authserver/login' && options.method === 'POST') return rejectedRoutes.post(url, options);
    throw new Error(`Unexpected request: ${url.href}`);
  }, { session: null, saved: { username: 'student', password: 'wrong-password' } });
  const rejected = await rejectedApp.invoke(['--json', 'txl', 'login']);
  assert.equal(rejected.exit, 4);
  assert.equal(rejected.payload.error.code, 'AUTH_CREDENTIALS_REJECTED');
  assert.equal(rejectedApp.state.session(), null);
});
