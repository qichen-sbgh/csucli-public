'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');
const { BASE_URL, createState } = require('../src/platforms/wxxy/session');

const IDENTITY = 'https://ca.csu.edu.cn';
const TARGET = `${BASE_URL}/site/csuPage/txl`;
const CALLBACK = `${BASE_URL}/a_csu/api/cas/index?redirect=${encodeURIComponent(TARGET)}&from=wap`;
const LOGIN_URL = `${IDENTITY}/authserver/login?service=${encodeURIComponent(CALLBACK)}`;
const LOGIN_HTML = `<html><body><form id="pwdFromId" action="/authserver/login">
  <input name="username"><input name="password"><input name="captcha">
  <input id="pwdEncryptSalt" value="0011223344556677"><input name="execution" value="e1">
</form></body></html>`;
const fakeSession = {
  schema_version: 1,
  base_url: BASE_URL,
  cookies: [{ name: 'eai-sess', value: 'news-session', domain: 'wxxy.csu.edu.cn', path: '/' }],
};
const sourceData = [
  {
    id: '1', name: '新闻通知', subscribe: 0,
    sites: [
      { id: '2', name: '校内通知', subscribe: 1 },
      { id: '1', name: '中南要闻', subscribe: 0 },
    ],
  },
  {
    id: '2', name: '学术活动', subscribe: 0,
    sites: [{ id: '6', name: '学术讲座', subscribe: 0 }],
  },
];
const articleRows = [
  {
    id: '100', cid: '2', title: '校内资讯样例', desc: '<p>摘要 <b>内容</b></p>',
    publish_time: '2026-12-23 09:00:00', site_name: '校内通知', author: '作者', publisher: '发布者',
    reader: '12', praise: '3', picurl: ['https://img.example/a.png'], url: 'javascript:alert(1)',
    app_url: 'https://wxxy.csu.edu.cn/app', attachment: [{ name: '附件.pdf', url: 'https://example.com/a.pdf' }],
  },
  {
    id: '101', cid: '2', title: '校内资讯第二条', desc: '第二条摘要',
    publish_time: '2026-12-22 09:00:00', site_name: '校内通知', author: '', publisher: '',
    reader: '5', praise: '1', picurl: [], url: 'https://news.example/101', app_url: '', attachment: '',
  },
  {
    id: '102', cid: '2', title: '校内资讯第三条', desc: '第三条摘要',
    publish_time: '2026-12-21 09:00:00', site_name: '校内通知', author: '', publisher: '',
    reader: '2', praise: '0', picurl: [], url: '', app_url: '', attachment: '',
  },
];

const response = (body, { status = 200, headers = {} } = {}) => new Response(body, { status, headers });
const jsonEnvelope = data => Response.json({ e: 0, m: '操作成功', d: data });
const redirect = (location, { cookies = [] } = {}) => {
  const headers = new Headers({ Location: location });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
};

function tempDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-news-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function harness(context, handler, { session = fakeSession, legacy = false, saved = null } = {}) {
  const directory = tempDirectory(context);
  if (legacy) {
    fs.mkdirSync(path.join(directory, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'sessions', 'txl.json'), JSON.stringify(session));
  } else {
    const state = createState(directory);
    if (session) state.saveSession(session);
  }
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
        return handler(url, options);
      },
      credentialStore,
      io: { interactive: false },
      now: () => new Date('2026-12-23T08:00:00Z'),
    });
    return { exit, stdout, stderr, payload: stdout ? JSON.parse(stdout) : null };
  }
  return { directory, invoke, requests, state: () => createState(directory) };
}

function newsRoutes(extra = {}) {
  return async (url, options) => {
    if (url.pathname === '/csunews/wap/default/classifies') return jsonEnvelope({ list: sourceData });
    if (url.pathname === '/csunews/wap/default/news-list') {
      const form = new URLSearchParams(options.body);
      const page = Number(form.get('page') || 1);
      const size = Number(form.get('pageSize') || 20);
      return jsonEnvelope({
        top: page === 1 ? [articleRows[0]] : [],
        list: articleRows.slice((page - 1) * size, page * size),
      });
    }
    if (url.pathname === '/csunews/wap/default/search') {
      const form = new URLSearchParams(options.body);
      const page = Number(form.get('page') || 1);
      const size = Number(form.get('pageSize') || 20);
      const matches = articleRows.filter(item => item.title.includes(form.get('keyword') || ''));
      return jsonEnvelope({ list: matches.slice((page - 1) * size, page * size) });
    }
    if (url.pathname === '/csunews/wap/default/news-detail') {
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('id'), '100');
      assert.equal(form.get('cid'), '2');
      return jsonEnvelope({
        info: {
          ...articleRows[0],
          info_from: '学校通知',
          content: '<p>第一段</p><script>evil()</script><p>第二段</p>',
          attachment: [{ name: '附件.pdf', url: 'https://example.com/a.pdf' }, { name: '坏链接', url: 'javascript:alert(1)' }],
        },
      });
    }
    if (extra[url.pathname]) return extra[url.pathname](url, options);
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${url.href}`);
  };
}

test('news sources lists categories and subscribed sources', async context => {
  const app = harness(context, newsRoutes());
  const result = await app.invoke(['--json', 'news', 'sources']);
  assert.equal(result.exit, 0);
  assert.deepEqual(result.payload.data, {
    categories: [
      {
        id: '1', name: '新闻通知', subscribed: false,
        sites: [
          { id: '2', name: '校内通知', subscribed: true },
          { id: '1', name: '中南要闻', subscribed: false },
        ],
      },
      { id: '2', name: '学术活动', subscribed: false, sites: [{ id: '6', name: '学术讲座', subscribed: false }] },
    ],
    total_categories: 2,
    total_sources: 3,
  });
  assert.equal(app.requests[0].options.method, 'GET');
});

test('news feed paginates the homepage stream and normalizes article fields', async context => {
  const app = harness(context, newsRoutes());
  const first = await app.invoke(['--json', 'news', 'feed', '--limit', '1']);
  assert.equal(first.exit, 0);
  assert.equal(first.payload.data.feed, 'follow');
  assert.equal(first.payload.data.page, 1);
  assert.equal(first.payload.data.has_more, true);
  assert.equal(first.payload.data.top.length, 1);
  assert.equal(first.payload.data.articles.length, 1);
  const article = first.payload.data.articles[0];
  assert.equal(article.id, '100');
  assert.equal(article.desc, '摘要 内容');
  assert.equal(article.url, '');
  assert.deepEqual(article.picurl, ['https://img.example/a.png']);
  assert.deepEqual(article.attachments, [{ name: '附件.pdf', url: 'https://example.com/a.pdf' }]);
  const form = new URLSearchParams(app.requests[0].options.body);
  assert.equal(form.get('cid'), 'follow');
  assert.equal(form.get('page'), '1');
  assert.equal(form.get('pageSize'), '1');

  const second = await app.invoke(['--json', 'news', 'feed', '--page', '2', '--limit', '1']);
  assert.equal(second.exit, 0);
  assert.equal(second.payload.data.page, 2);
  assert.deepEqual(second.payload.data.top, []);
  assert.equal(second.payload.data.articles[0].id, '101');
  assert.equal(second.payload.data.has_more, true);
});

test('news search filters and supports safe pagination', async context => {
  const app = harness(context, newsRoutes());
  const result = await app.invoke(['--json', 'news', 'search', '校内', '--limit', '1']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.keyword, '校内');
  assert.equal(result.payload.data.articles.length, 1);
  assert.equal(result.payload.data.has_more, true);
  const form = new URLSearchParams(app.requests[0].options.body);
  assert.equal(form.get('keyword'), '校内');
  assert.equal(form.get('page'), '1');
  assert.equal(form.get('pageSize'), '1');

  const second = await app.invoke(['--json', 'news', 'search', '校内', '--page', '2', '--limit', '1']);
  assert.equal(second.exit, 0);
  assert.equal(second.payload.data.articles[0].id, '101');
  for (const args of [
    ['--json', 'news', 'search', ' '],
    ['--json', 'news', 'search', '校内', '--page', '0'],
    ['--json', 'news', 'search', '校内', '--limit', '101'],
  ]) {
    const bad = await app.invoke(args);
    assert.equal(bad.exit, 2);
    assert.equal(bad.payload.error.code, 'INVALID_INPUT');
  }
});

test('news read converts HTML to text and can return raw HTML', async context => {
  const app = harness(context, newsRoutes());
  const text = await app.invoke(['--json', 'news', 'read', '100', '--cid', '2']);
  assert.equal(text.exit, 0);
  assert.equal(text.payload.data.title, '校内资讯样例');
  assert.equal(text.payload.data.info_from, '学校通知');
  assert.equal(text.payload.data.content_format, 'text');
  assert.equal(text.payload.data.content, '第一段\n第二段');
  assert.equal(text.payload.data.content_html, undefined);
  assert.deepEqual(text.payload.data.attachments, [{ name: '附件.pdf', url: 'https://example.com/a.pdf' }]);
  assert.doesNotMatch(text.payload.data.content, /script|evil/);

  const html = await app.invoke(['--json', 'news', 'read', '100', '--cid', '2', '--html']);
  assert.equal(html.exit, 0);
  assert.equal(html.payload.data.content_format, 'html');
  assert.match(html.payload.data.content_html, /<p>第一段<\/p>/);
  assert.equal(html.payload.data.content, undefined);
});

test('news status uses shared wxxy session and supports legacy txl.json migration', async context => {
  const app = harness(context, newsRoutes(), { legacy: true });
  const status = await app.invoke(['--json', 'news', 'status']);
  assert.equal(status.exit, 0);
  assert.deepEqual(status.payload.data, { platform: 'news', local_session: true, session_state: 'cached' });
  assert.equal(app.requests.length, 0);
  const verified = await app.invoke(['--json', 'news', 'status', '--verify']);
  assert.equal(verified.exit, 0);
  assert.equal(verified.payload.data.session_state, 'verified');
  const state = app.state();
  assert.deepEqual(state.session(), fakeSession);
  state.saveSession(fakeSession);
  assert.equal(fs.existsSync(path.join(app.directory, 'sessions', 'txl.json')), false);
  assert.deepEqual(state.session(), fakeSession);
  const removed = await app.invoke(['--json', 'news', 'logout']);
  assert.equal(removed.exit, 0);
  assert.equal(removed.payload.data.removed, true);
  assert.equal(app.state().session(), null);
});

test('news session expiration returns AUTH_EXPIRED and does not leak a redirect', async context => {
  const app = harness(context, async (url) => {
    if (url.pathname === '/csunews/wap/default/classifies') {
      return redirect(`${BASE_URL}/uc/wap/login?redirect=${encodeURIComponent(TARGET)}`);
    }
    throw new Error(`Unexpected request: ${url.href}`);
  });
  const result = await app.invoke(['--json', 'news', 'status', '--verify']);
  assert.equal(result.exit, 4);
  assert.equal(result.payload.error.code, 'AUTH_EXPIRED');
  assert.doesNotMatch(JSON.stringify(result.payload), /login\?redirect|eai-sess/);
});

test('explicit and automatic news login verify over CAS and share the session with txl', async context => {
  const handler = async (url, options) => {
    if (url.pathname === '/uc/wap/login') return redirect(CALLBACK);
    if (url.pathname === '/a_csu/api/cas/index') {
      if (!url.searchParams.has('ticket')) return redirect(LOGIN_URL);
      return redirect(TARGET, {
        cookies: ['eai-sess=news-login-session; Path=/; Secure; HttpOnly', 'UUkey=news-extra; Path=/; HttpOnly'],
      });
    }
    if (url.origin === IDENTITY && url.pathname === '/authserver/login') {
      if (options.method === 'POST') {
        const form = new URLSearchParams(options.body);
        assert.equal(form.get('username'), 'student');
        assert.notEqual(form.get('password'), 'raw-password');
        return redirect(`${CALLBACK}&ticket=ST-1`, { cookies: ['CASTGC=castgc-value; Path=/; Secure; HttpOnly'] });
      }
      return response(LOGIN_HTML, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/authserver/checkNeedCaptcha.htl') {
      return response('{"isNeed":false}', { headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.href === TARGET) return response('<html>target</html>', { headers: { 'Content-Type': 'text/html' } });
    if (url.pathname === '/csunews/wap/default/classifies') {
      assert.match(options.headers.get('cookie'), /eai-sess=news-login-session/);
      return jsonEnvelope({ list: sourceData });
    }
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${url.href}`);
  };
  for (const command of ['login', 'sources']) {
    const app = harness(context, handler, { session: null, saved: { username: 'student', password: 'raw-password' } });
    const result = await app.invoke(['--json', 'news', command]);
    assert.equal(result.exit, 0, result.stdout);
    if (command === 'login') {
      assert.equal(result.payload.data.platform, 'news');
      assert.equal(result.payload.data.local_session, true);
    } else {
      assert.equal(result.payload.data.total_categories, sourceData.length);
    }
    const checks = app.requests.filter(({ url }) => url.pathname === '/csunews/wap/default/classifies');
    assert.equal(checks.length, command === 'login' ? 1 : 2);
    const session = app.state().session();
    assert.equal(session.cookies.some(cookie => cookie.name === 'eai-sess'), true);
    assert.equal(JSON.stringify(session).includes('castgc-value'), false);
    const requestCount = app.requests.length;
    const txlStatus = await app.invoke(['--json', 'txl', 'status']);
    assert.equal(txlStatus.payload.data.session_state, 'cached');
    assert.equal(app.requests.length, requestCount);
  }
});
