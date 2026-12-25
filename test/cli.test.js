'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { CookieJar } = require('tough-cookie');
const { run } = require('../src/cli');
const { LMS, createState } = require('../src/platforms/tronclass/state');

const IDENTITY = 'https://ca.csu.edu.cn';
const CAS_LOGIN = `${IDENTITY}/authserver/login`;
const CAS_HOME = `${IDENTITY}/authserver/index.do`;
const AUTH_PAGE = `${IDENTITY}/authserver/login?service=fixture`;
const BROKER = 'https://cas.csu.edu.cn/auth/fixture';
const fixedTime = new Date('2026-12-20T12:00:00Z');
const profile = { id: 12, user_no: 'fixture-user' };
const activity = { id: 71, course_id: 17, title: '作业样例', type: 'homework', published: true };
const fakeSession = {
  schema_version: 1, base_url: LMS, x_session_id: 'mock-session-id',
  cookies: [{ name: 'session', value: 'mock-cookie', domain: 'lms.csu.edu.cn', path: '/' }],
};
const casCredentials = { username: 'fixture', password: 'test-password' };
const loginForm = `
  <form id="pwdFromId" action="/authserver/login">
    <input name="username"><input name="password"><input name="captcha">
    <input id="pwdEncryptSalt" value="0011223344556677"><input name="execution" value="fixture">
  </form>
`;

const json = (data, status = 200) => Response.json(data, { status });
const empty = status => new Response(null, { status });
const redirect = (where, status = 302) => new Response(null, { status, headers: { Location: where } });
const routeKey = (method, route) => `${method} ${LMS}${route}`;

function harness(context, routes = {}, { loggedIn = true, env = {}, saved = null, casSessionStore, keychainSupported = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-test-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const state = createState(directory);
  if (loggedIn) state.saveSession(fakeSession);
  const trace = [];
  let stored = saved;
  let credentialReads = 0;
  const credentialStore = {
    supported: keychainSupported,
    get() { credentialReads += 1; return stored; },
    save(value) { stored = value; },
    clear() {
      const found = stored !== null;
      stored = null;
      return found;
    },
  };
  const fetchImpl = async (url, options) => {
    const key = `${options.method || 'GET'} ${url.origin}${url.pathname}`;
    assert.equal(options.redirect, 'manual');
    trace.push(key);
    const reply = routes[key];
    assert.ok(reply, `Unexpected request: ${key}`);
    return reply(url, options);
  };

  async function invoke(argv, { answers, raw = false, io: ioOverride } = {}) {
    let stdout = '';
    let stderr = '';
    const notes = [];
    const prompts = [];
    const remaining = [...(answers || [])];
    const io = ioOverride || {
      interactive: answers !== undefined,
      note(message) { notes.push(message); },
      async ask(message) {
        prompts.push(message);
        assert.ok(remaining.length, `Unexpected prompt: ${message}`);
        return remaining.shift();
      },
      async captcha() { assert.fail('Unexpected CAPTCHA prompt'); },
    };
    const exit = await run(raw ? argv : ['--json', ...argv], {
      env: { ...env, CSUCLI_DATA_DIR: directory },
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } },
      io, fetchImpl, credentialStore, casSessionStore, now: () => fixedTime,
    });
    return { exit, stdout, stderr, notes, prompts, payload: !raw && stdout ? JSON.parse(stdout) : null };
  }

  return { directory, invoke, state, trace, stored: () => stored, credentialReads: () => credentialReads };
}

function courseRoutes() {
  return {
    [routeKey('GET', '/api/profile')]: () => json(profile),
    [routeKey('GET', '/api/users/12/courses')]: url => {
      const page = url.searchParams.get('page');
      assert.equal(url.searchParams.get('page_size'), '100');
      return json({
        courses: page === '1'
          ? [{ id: 17, name: '当前课', start_date: '2026-12-01', end_date: '2027-01-01' }]
          : [{ id: 18, name: '历史课', end_date: '2020-01-01' }],
        pages: 2,
      });
    },
  };
}

function casRoutes({ requiresCaptcha = false, loginTarget = AUTH_PAGE, captchaAsText = false } = {}) {
  const key = method => `${method} ${IDENTITY}/authserver/login`;
  const referer = loginTarget.replace(/^http:/, 'https:');
  return {
    [routeKey('GET', '/api/profile')]: (url, request) => {
      assert.equal(request.headers.get('Origin'), null);
      assert.equal(request.headers.get('Referer'), null);
      assert.equal(request.body, undefined);
      if (!url.searchParams.get('ticket')) return redirect(BROKER);
      const headers = new Headers({ 'X-Session-Id': 'issued-session-id' });
      headers.append('Set-Cookie', 'session=issued-cookie; Secure; HttpOnly; Path=/');
      headers.append('Set-Cookie', 'sub=other-path; Secure; Path=/other');
      return Response.json(profile, { headers });
    },
    [`GET ${BROKER}`]: () => redirect(loginTarget),
    [key('GET')]: () => new Response(loginForm, { headers: { 'Content-Type': 'text/html' } }),
    [`GET ${IDENTITY}/authserver/checkNeedCaptcha.htl`]: (url, request) => {
      assert.equal(url.searchParams.get('username'), 'fixture');
      assert.match(url.searchParams.get('_'), /^\d+$/);
      assert.equal(request.headers.get('Referer'), referer);
      assert.equal(request.headers.get('X-Requested-With'), 'XMLHttpRequest');
      if (captchaAsText) {
        return new Response(JSON.stringify({ isNeed: requiresCaptcha }), {
          headers: { 'content-type': 'text/plain;charset=UTF-8' },
        });
      }
      return json({ isNeed: requiresCaptcha });
    },
    [`GET ${IDENTITY}/authserver/getCaptcha.htl`]: (url, request) => {
      assert.equal(request.headers.get('Referer'), referer);
      return new Response('image fixture', { headers: { 'Content-Type': 'image/png' } });
    },
    [key('POST')]: (url, request) => {
      assert.equal(request.headers.get('Origin'), IDENTITY);
      assert.equal(request.headers.get('Referer'), referer);
      assert.equal(url.searchParams.get('service'), 'fixture');
      assert.equal(request.body.get('username'), 'fixture');
      assert.equal(request.body.get('execution'), 'fixture');
      assert.notEqual(request.body.get('password'), 'test-password');
      assert.match(request.body.get('password'), /^[A-Za-z0-9+/]+=*$/);
      if (requiresCaptcha) assert.equal(request.body.get('captcha'), 'manual-code');
      return redirect(`${LMS}/api/profile?ticket=mock`);
    },
  };
}

function directCasRoutes({ verified = true, requiresCaptcha = false } = {}) {
  return {
    [`GET ${CAS_LOGIN}`]: (url, request) => {
      assert.equal(url.href, CAS_LOGIN);
      const cookie = request.headers.get('cookie');
      if (cookie) {
        assert.match(cookie, /^CASTGC=(?:fixture-cas|stale)$/);
        if (verified && cookie === 'CASTGC=fixture-cas') return redirect('/authserver/index.do');
      }
      return new Response(loginForm, { headers: { 'Content-Type': 'text/html' } });
    },
    [`GET ${IDENTITY}/authserver/checkNeedCaptcha.htl`]: (url, request) => {
      assert.equal(url.searchParams.get('username'), 'fixture');
      assert.equal(request.headers.get('Referer'), CAS_LOGIN);
      return json({ isNeed: requiresCaptcha });
    },
    [`POST ${CAS_LOGIN}`]: (url, request) => {
      assert.equal(url.href, CAS_LOGIN);
      assert.equal(request.headers.get('Origin'), IDENTITY);
      assert.equal(request.body.get('username'), 'fixture');
      assert.notEqual(request.body.get('password'), 'test-password');
      const response = redirect(CAS_HOME);
      response.headers.append('Set-Cookie', 'CASTGC=fixture-cas; Path=/authserver; HttpOnly');
      response.headers.append('Set-Cookie', 'JSESSIONID=transient; Path=/authserver; Secure; HttpOnly');
      return response;
    },
  };
}

test('help, version, and offline auth status work without a session', async context => {
  const app = harness(context, {}, { loggedIn: false });
  const help = await app.invoke(['tronclass', 'exams', '--help'], { raw: true });
  assert.equal(help.exit, 0);
  assert.match(help.stdout, /classroom-take/);
  const version = await app.invoke(['version']);
  assert.equal(version.payload.data.version, '0.2.0');
  const status = await app.invoke(['auth', 'status']);
  assert.deepEqual(status.payload.data, {
    platform: 'cas', local_session: false, session_state: 'missing',
  });
  const courses = await app.invoke(['tronclass', 'courses', 'list']);
  assert.equal(courses.exit, 4);
  assert.equal(courses.payload.error.code, 'AUTH_REQUIRED');
  assert.match(courses.payload.error.message, /csucli tronclass login/);
  assert.deepEqual(app.trace, []);
});

test('JSON mode reports argument errors once without echoing argv', async context => {
  const app = harness(context);
  const cases = [
    ['--private=synthetic-secret', '--json'],
    ['unknown-synthetic-secret', '--json'],
    ['tronclass', '--json'],
    ['jwc', 'gxh', 'apply', '--json'],
    ['ecard', 'recharge', '--json'],
    ['--json', 'ecard', 'recharge', '--amount'],
    ['--json', 'version', 'synthetic-secret'],
  ];
  for (const argv of cases) {
    const { exit, stdout, stderr } = await app.invoke(argv, { raw: true });
    assert.equal(exit, 1);
    assert.equal(stderr, '');
    assert.equal(stdout.trim().split('\n').length, 1);
    assert.doesNotMatch(stdout, /synthetic-secret/);
    const { schema_version, ok, error } = JSON.parse(stdout);
    assert.equal(schema_version, 1);
    assert.equal(ok, false);
    assert.equal(error.code, 'INVALID_INPUT');
    assert.match(error.message, /--help/);
  }
  const literal = await app.invoke(['version', '--', '--json'], { raw: true });
  assert.equal(literal.exit, 1);
  assert.equal(literal.stdout, '');
  assert.match(literal.stderr, /too many arguments/);
  for (const argv of [['--json', 'jwc', 'gxh', 'apply', '--help'], ['--json', '--version']]) {
    const result = await app.invoke(argv, { raw: true });
    assert.equal(result.exit, 0);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /^(Usage:|\d+\.\d+\.\d+)/);
  }
  assert.deepEqual(app.trace, []);
});

test('auth login verifies a CAS-only session, and auth logout leaves TronClass untouched', async context => {
  let cookies = [];
  const casSessionStore = {
    supported: true,
    get: () => cookies,
    save(value) {
      assert.deepEqual(value.map(cookie => cookie.key), ['CASTGC']);
      assert.ok(value.every(cookie => cookie.secure && cookie.httpOnly && cookie.hostOnly));
      cookies = value;
      return true;
    },
    clear() { cookies = []; return true; },
  };
  const app = harness(context, directCasRoutes(), {
    saved: { username: 'fixture', password: 'test-password' }, casSessionStore,
  });
  const login = await app.invoke(['auth', 'login', '--diagnose']);
  assert.equal(login.exit, 0, login.stdout);
  assert.deepEqual(login.payload.data, {
    platform: 'cas', local_session: true, session_state: 'verified', reused_session: false,
  });
  assert.deepEqual(app.trace, [
    `GET ${CAS_LOGIN}`, `GET ${IDENTITY}/authserver/checkNeedCaptcha.htl`, `POST ${CAS_LOGIN}`, `GET ${CAS_LOGIN}`,
  ]);
  assert.doesNotMatch(login.stdout + login.notes.join('\n'), /fixture-cas|test-password|transient/);
  assert.deepEqual(app.state.session(), fakeSession);

  const local = await app.invoke(['auth', 'status']);
  assert.equal(local.payload.data.session_state, 'cached');
  assert.equal(app.trace.length, 4);
  const checked = await app.invoke(['auth', 'status', '--verify']);
  assert.equal(checked.payload.data.session_state, 'verified');
  const reused = await app.invoke(['auth', 'login']);
  assert.equal(reused.payload.data.reused_session, true);
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);
  const unsafeLogout = await app.invoke(['auth', 'logout', '--remote', '--yes']);
  assert.equal(unsafeLogout.exit, 2);
  assert.equal(cookies.length, 1);
  const logout = await app.invoke(['auth', 'logout']);
  assert.deepEqual(logout.payload.data, { platform: 'cas', removed: true });
  assert.deepEqual(app.state.session(), fakeSession);
  assert.equal(app.trace.length, 6);
});

test('CAS accepts the existing credential environment without a keychain', async context => {
  const app = harness(context, directCasRoutes(), {
    loggedIn: false,
    env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
    casSessionStore: {
      supported: false,
      get: () => assert.fail('No keychain read expected'),
      save: () => assert.fail('No keychain write expected'),
    },
  });
  const result = await app.invoke(['auth', 'login']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.session_state, 'verified');
  assert.equal(result.payload.data.local_session, false);
  assert.equal(app.state.session(), null);
});

test('CAS login saves terminal credentials only after a verified login and explicit opt-in', async context => {
  const previous = { username: 'previous', password: 'previous-password' };
  for (const verified of [true, false]) {
    const app = harness(context, directCasRoutes({ verified }), {
      loggedIn: false,
      saved: previous,
      casSessionStore: {
        supported: true,
        get: () => assert.fail('Explicit setup must not reuse an old CAS session'),
        save: () => { assert.equal(app.stored(), previous); return true; },
      },
    });
    const result = await app.invoke(['auth', 'login', '--save-credentials'], {
      raw: true, answers: [casCredentials.username, casCredentials.password],
    });
    assert.equal(result.exit, verified ? 0 : 4);
    assert.equal(result.prompts.length, 2);
    assert.equal(app.credentialReads(), 0);
    assert.deepEqual(app.stored(), verified ? casCredentials : previous);
    assert.equal(app.state.session(), null);
    assert.doesNotMatch(result.stdout + result.stderr, /test-password|fixture-cas/);
    if (verified) assert.match(result.stdout, /CAS 凭据已保存/);
  }
});

test('CAS credential setup rejects noninteractive and unsupported use without a network request', async context => {
  const app = harness(context, {}, { loggedIn: false });
  const noninteractive = await app.invoke(['auth', 'login', '--save-credentials']);
  assert.equal(noninteractive.payload.error.code, 'INTERACTIVE_REQUIRED');
  const platform = await app.invoke(['auth', 'login', '--platform', 'tronclass', '--save-credentials']);
  assert.equal(platform.payload.error.code, 'INVALID_INPUT');
  assert.deepEqual(app.trace, []);

  const unsupported = harness(context, {}, { keychainSupported: false });
  const result = await unsupported.invoke(['auth', 'login', '--save-credentials']);
  assert.equal(result.payload.error.code, 'KEYCHAIN_UNAVAILABLE');
  assert.deepEqual(unsupported.trace, []);
});

test('CAS queries establish or renew the platform session once and keep a valid session silent', async context => {
  const profileRoute = routeKey('GET', '/api/profile');
  const coursesRoute = routeKey('GET', '/api/users/12/courses');
  const login = casRoutes();
  for (const loggedIn of [false, true]) {
    const app = harness(context, {
      ...courseRoutes(),
      ...login,
      [profileRoute]: (url, request) => {
        const cookie = request.headers.get('cookie');
        if (cookie?.includes('session=mock-cookie')) return empty(401);
        if (cookie?.includes('session=issued-cookie')) return json(profile);
        return login[profileRoute](url, request);
      },
    }, { loggedIn, saved: casCredentials });
    const first = await app.invoke(['tronclass', 'courses', 'list'], { raw: true, answers: [] });
    assert.equal(first.exit, 0, first.stderr);
    assert.match(first.stdout, /当前课/);
    assert.deepEqual(first.prompts, []);
    assert.deepEqual(first.notes, []);
    const loginRoute = `POST ${CAS_LOGIN}`;
    assert.equal(app.trace.filter(route => route === loginRoute).length, 1);
    assert.equal(app.credentialReads(), 1);
    assert.equal(app.state.session().cookies[0].value, 'issued-cookie');

    app.trace.length = 0;
    const next = await app.invoke(['tronclass', 'courses', 'list', '--active']);
    assert.equal(next.exit, 0, next.stdout);
    assert.deepEqual(app.trace, [profileRoute, coursesRoute, coursesRoute]);
    assert.equal(app.credentialReads(), 1);
    assert.doesNotMatch(next.stdout, /issued-cookie|test-password|fixture-user/);
  }
});

test('automatic CAS prefers injected credentials and does not loop if the new session is rejected', async context => {
  const profileRoute = routeKey('GET', '/api/profile');
  const login = casRoutes();
  const app = harness(context, {
    ...login,
    [profileRoute]: (url, request) => request.headers.has('cookie')
      ? empty(401)
      : login[profileRoute](url, request),
  }, {
    loggedIn: false,
    env: { CSUCLI_USERNAME: casCredentials.username, CSUCLI_PASSWORD: casCredentials.password },
    saved: { username: 'wrong-source', password: 'wrong-password' },
  });
  const result = await app.invoke(['tronclass', 'courses', 'list']);
  assert.equal(result.payload.error.code, 'AUTH_EXPIRED');
  assert.equal(app.trace.filter(route => route === `POST ${CAS_LOGIN}`).length, 1);
  assert.equal(app.credentialReads(), 0);
});

test('automatic CAS stops at CAPTCHA or a rejected password without prompting or retrying', async context => {
  for (const requiresCaptcha of [true, false]) {
    const app = harness(context, {
      ...casRoutes({ requiresCaptcha }),
      [`POST ${CAS_LOGIN}`]: () => new Response('<p id="formErrorTip">用户名或密码错误</p>', {
        status: 401, headers: { 'Content-Type': 'text/html' },
      }),
    }, { loggedIn: false, saved: casCredentials });
    const result = await app.invoke(['tronclass', 'courses', 'list'], { raw: true, answers: [] });
    assert.equal(result.exit, 4);
    assert.match(result.stderr, requiresCaptcha ? /本人识别图片验证码/ : /请更新 CAS 凭据/);
    assert.deepEqual(result.prompts, []);
    assert.deepEqual(result.notes, []);
    assert.equal(app.trace.filter(route => route === `POST ${CAS_LOGIN}`).length, requiresCaptcha ? 0 : 1);
    assert.ok(!app.trace.some(route => route.includes('getCaptcha.htl')));
    assert.equal(app.state.session(), null);
    assert.equal(app.stored(), casCredentials);
  }
});

test('automatic CAS reports the official entry for phone verification', async context => {
  const app = harness(context, {
    ...casRoutes(),
    [`POST ${CAS_LOGIN}`]: () => new Response('<p id="formErrorTip">新设备登录，请完成手机验证</p>', {
      status: 401, headers: { 'Content-Type': 'text/html' },
    }),
  }, { loggedIn: false, saved: casCredentials });
  const result = await app.invoke(['tronclass', 'courses', 'list']);
  assert.equal(result.payload.error.code, 'AUTH_BROWSER_REQUIRED');
  assert.equal(result.payload.error.action_url, CAS_LOGIN);
  assert.equal(app.trace.filter(route => route === `POST ${CAS_LOGIN}`).length, 1);
  assert.equal(app.state.session(), null);
});

test('CAS opt-out, status and independent platforms do not attempt automatic CAS login', async context => {
  const app = harness(context, {}, { loggedIn: false, saved: casCredentials });
  const disabled = await app.invoke(['--no-auto-login', 'tronclass', 'courses', 'list']);
  assert.equal(disabled.payload.error.code, 'AUTH_REQUIRED');
  assert.doesNotMatch(disabled.payload.error.message, /--save-credentials/);
  const status = await app.invoke(['tronclass', 'status', '--verify']);
  assert.equal(status.payload.data.session_state, 'missing');
  const utility = await app.invoke(['utility', 'balance']);
  assert.equal(utility.payload.error.code, 'AUTH_REQUIRED');
  assert.match(utility.payload.error.message, /utility login/);
  assert.equal(app.credentialReads(), 0);
  const kxt = await app.invoke(['kxt', 'schedule', 'today']);
  assert.equal(kxt.payload.error.code, 'KXT_CREDENTIALS_REQUIRED');
  assert.deepEqual(app.trace, []);
});

test('non-auth errors and a failed write do not start or replay CAS login', async context => {
  const profileRoute = routeKey('GET', '/api/profile');
  const submitRoute = routeKey('POST', '/api/course/activities/71/submissions');
  const app = harness(context, {
    [profileRoute]: () => empty(403),
    [routeKey('GET', '/api/activities/71')]: () => json(activity),
    [submitRoute]: () => empty(401),
  }, { saved: casCredentials });
  const denied = await app.invoke(['tronclass', 'courses', 'list']);
  assert.equal(denied.payload.error.code, 'ACCESS_DENIED');
  const submit = await app.invoke(['tronclass', 'homework', 'submit', '71', '--comment', '测试', '--yes']);
  assert.equal(submit.payload.error.code, 'AUTH_EXPIRED');
  assert.equal(app.trace.filter(route => route === submitRoute).length, 1);
  assert.ok(!app.trace.some(route => route.includes(IDENTITY)));
  assert.equal(app.credentialReads(), 0);
});

test('CAS does not save a ticket that the school will not verify', async context => {
  const stale = new CookieJar().setCookieSync('CASTGC=stale; Path=/authserver; Secure; HttpOnly', CAS_LOGIN);
  const app = harness(context, directCasRoutes({ verified: false }), {
    loggedIn: false, saved: { username: 'fixture', password: 'test-password' },
    casSessionStore: {
      supported: true,
      get: () => [stale],
      save: () => assert.fail('Unverified tickets must not be cached'),
    },
  });
  const status = await app.invoke(['auth', 'status', '--verify']);
  assert.equal(status.payload.error.code, 'AUTH_EXPIRED');
  const login = await app.invoke(['auth', 'login', '--force']);
  assert.equal(login.payload.error.code, 'AUTH_FAILED');
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);
  assert.equal(app.state.session(), null);
});

test('standalone CAS renews a locally cached ticket once when the school returns a login form', async context => {
  const stale = new CookieJar().setCookieSync('CASTGC=stale; Path=/authserver; Secure; HttpOnly', CAS_LOGIN);
  let savedTickets = [];
  const app = harness(context, directCasRoutes(), {
    loggedIn: false, saved: casCredentials,
    casSessionStore: {
      supported: true,
      get: () => [stale],
      save(cookies) { savedTickets = cookies; return true; },
    },
  });
  const result = await app.invoke(['auth', 'login']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.reused_session, false);
  assert.equal(app.credentialReads(), 1);
  assert.deepEqual(savedTickets.map(ticket => ticket.value), ['fixture-cas']);
  assert.equal(app.trace.filter(route => route === `POST ${CAS_LOGIN}`).length, 1);
});

test('CAS ticket verification does not retry a transient failure or a phone verification challenge', async context => {
  const ticket = new CookieJar().setCookieSync('CASTGC=fixture-cas; Path=/authserver; Secure; HttpOnly', CAS_LOGIN);
  const phoneChallenge = '<p id="formErrorTip">新设备登录，请完成手机验证</p>';
  const cases = [
    [() => empty(503), 'AUTH_FAILED'],
    [() => new Response(phoneChallenge, { status: 401, headers: { 'Content-Type': 'text/html' } }), 'AUTH_BROWSER_REQUIRED'],
    [() => new Response(loginForm + phoneChallenge, { headers: { 'Content-Type': 'text/html' } }), 'AUTH_BROWSER_REQUIRED'],
  ];
  for (const [reply, code] of cases) {
    const app = harness(context, { [`GET ${CAS_LOGIN}`]: reply }, {
      loggedIn: false, saved: casCredentials,
      casSessionStore: {
        supported: true,
        get: () => [ticket],
        save: () => assert.fail('Unverified tickets must not be cached'),
      },
    });
    const result = await app.invoke(['auth', 'login']);
    assert.equal(result.payload.error.code, code);
    if (code === 'AUTH_BROWSER_REQUIRED') assert.equal(result.payload.error.action_url, CAS_LOGIN);
    assert.equal(app.credentialReads(), 0);
    assert.deepEqual(app.trace, [`GET ${CAS_LOGIN}`]);
  }
});

test('standalone CAS stops for manual CAPTCHA and does not post the password', async context => {
  const app = harness(context, directCasRoutes({ requiresCaptcha: true }), {
    loggedIn: false,
    env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const result = await app.invoke(['auth', 'login']);
  assert.equal(result.payload.error.code, 'CAPTCHA_REQUIRED');
  assert.match(result.payload.error.message, /csucli auth login/);
  assert.equal(app.trace.length, 2);
});

test('auth login with an explicit platform still supports the old TronClass command', async context => {
  const app = harness(context, { [routeKey('GET', '/api/profile')]: () => json(profile) });
  const result = await app.invoke(['auth', 'login', '--platform', 'tronclass']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.platform, 'tronclass');
  assert.equal(result.payload.data.reused_session, true);
  assert.deepEqual(app.trace, [routeKey('GET', '/api/profile')]);
});

test('tronclass status stays offline by default and online verification returns no profile data', async context => {
  const app = harness(context, { [routeKey('GET', '/api/profile')]: () => json(profile) });
  const local = await app.invoke(['tronclass', 'status']);
  assert.equal(local.payload.data.session_state, 'cached');
  assert.deepEqual(app.trace, []);
  const verified = await app.invoke(['tronclass', 'status', '--verify']);
  assert.equal(verified.payload.data.session_state, 'verified');
  assert.equal(verified.payload.data.verified, true);
  assert.doesNotMatch(verified.stdout, /fixture-user|mock-session-id|mock-cookie/);
  assert.deepEqual(app.trace, [routeKey('GET', '/api/profile')]);
});

test('tronclass login reuses a verified session without asking for credentials', async context => {
  const app = harness(context, { [routeKey('GET', '/api/profile')]: () => json(profile) });
  const result = await app.invoke(['tronclass', 'login']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.reused_session, true);
  assert.equal(result.payload.data.session_state, 'verified');
  assert.deepEqual(app.trace, [routeKey('GET', '/api/profile')]);
  assert.deepEqual(app.state.session(), fakeSession);
});

test('a successful HTTP response without a user profile cannot verify the session', async context => {
  const app = harness(context, {
    [routeKey('GET', '/api/profile')]: () => json({ message: 'Not a profile' }),
  });
  const result = await app.invoke(['tronclass', 'login']);
  assert.equal(result.exit, 1);
  assert.equal(result.payload.error.code, 'UPSTREAM_RESPONSE');
  assert.deepEqual(app.trace, [routeKey('GET', '/api/profile')]);
  assert.deepEqual(app.state.session(), fakeSession);
});

test('expired sessions permit re-login but permission errors do not prompt for credentials', async context => {
  for (const [statusCode, errorCode] of [[401, 'CREDENTIALS_REQUIRED'], [403, 'ACCESS_DENIED']]) {
    const app = harness(context, { [routeKey('GET', '/api/profile')]: () => empty(statusCode) });
    const result = await app.invoke(['tronclass', 'login']);
    assert.equal(result.exit, 4);
    assert.equal(result.payload.error.code, errorCode);
    assert.deepEqual(app.trace, [routeKey('GET', '/api/profile')]);
    assert.deepEqual(app.state.session(), fakeSession);
  }
});

test('force login replaces an existing session without checking it first', async context => {
  const app = harness(context, casRoutes(), {
    env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const result = await app.invoke(['tronclass', 'login', '--force']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.reused_session, false);
  assert.equal(app.state.session().cookies[0].value, 'issued-cookie');
  assert.equal(app.trace.filter(route => route === routeKey('GET', '/api/profile')).length, 2);
});

test('a CAS redirect without a verified platform profile preserves the existing sessions', async context => {
  const routes = casRoutes();
  routes[`POST ${IDENTITY}/authserver/login`] = () => new Response(null, { status: 302, headers: {
    Location: `${LMS}/api/profile?ticket=fixture`,
    'Set-Cookie': 'CASTGC=fixture-cas; Path=/authserver; Secure; HttpOnly',
  } });
  routes[routeKey('GET', '/api/profile')] = url => url.searchParams.has('ticket')
    ? Response.json({ message: 'Not a profile' }, { headers: { 'Set-Cookie': 'session=unverified; Secure; Path=/' } })
    : redirect(BROKER);
  let saves = 0;
  const app = harness(context, routes, {
    saved: { username: 'fixture', password: 'test-password' },
    casSessionStore: { supported: true, save() { saves += 1; } },
  });
  const result = await app.invoke(['tronclass', 'login', '--force', '--remember-cas']);
  assert.equal(result.payload.error.code, 'AUTH_FAILED');
  assert.equal(saves, 0);
  assert.deepEqual(app.state.session(), fakeSession);
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);
});

test('CAS requests remember-me only when opted in and the school offers an enabled checkbox', async context => {
  const offered = '<input type="checkbox" name="rememberMe" value="true">';
  const cases = [
    [false, offered, false],
    [true, offered, true],
    [true, '<input type="checkbox" name="rememberMe" value="true" disabled>', false],
    [true, `<fieldset disabled>${offered}</fieldset>`, false],
    [true, `<div hidden>${offered}</div>`, false],
    [true, '', false],
  ];
  for (const [optIn, checkbox, requested] of cases) {
    const routes = casRoutes();
    routes[`GET ${IDENTITY}/authserver/login`] = () => new Response(
      loginForm.replace('</form>', `${checkbox}</form>`), { headers: { 'Content-Type': 'text/html' } },
    );
    const postRoute = `POST ${IDENTITY}/authserver/login`;
    const submit = routes[postRoute];
    let submittedRemember;
    routes[postRoute] = (url, request) => {
      submittedRemember = request.body.get('rememberMe');
      return submit(url, request);
    };
    const app = harness(context, routes, {
      loggedIn: false, saved: { username: 'fixture', password: 'fixture-password' },
      casSessionStore: {
        supported: true,
        get: () => assert.fail('Forced login must not read the CAS cache'),
        save: cookies => {
          assert.equal(cookies.length, 0);
          return false;
        },
      },
    });
    const result = await app.invoke(['tronclass', 'login', '--force', '--diagnose', ...(optIn ? ['--remember-cas'] : [])]);
    assert.equal(result.exit, 0, result.stdout);
    assert.equal(submittedRemember, requested ? 'true' : null, checkbox);
    const events = result.notes.filter(note => note.startsWith('[auth] ')).map(note => JSON.parse(note.slice('[auth] '.length)));
    assert.deepEqual(events.find(event => event.stage === 'credentials'), { stage: 'credentials', source: 'keychain' });
    const formIndex = events.findIndex(event => event.stage === 'password_form');
    assert.deepEqual(events[formIndex], { stage: 'password_form', captcha_required: false, remember_requested: requested });
    assert.equal(events[formIndex + 1].stage, 'password_submit');
    assert.deepEqual(events.find(event => event.stage === 'cas_cache'), optIn ? {
      stage: 'cas_cache', remember_requested: requested, candidate_cookies: 0, saved: false,
    } : undefined);
    assert.doesNotMatch(result.notes.join('\n'), /fixture/);
    assert.equal(app.trace.filter(route => route === postRoute).length, 1);
  }
});

test('remember-cas uses the local CAS cache before reading credentials, and force ignores it', async context => {
  const { CookieJar } = require('tough-cookie');
  const cookie = new CookieJar().setCookieSync('CASTGC=fixture-identity; Path=/authserver; Secure; HttpOnly', AUTH_PAGE);
  const routes = casRoutes();
  const authRoute = `GET ${IDENTITY}/authserver/login`;
  const passwordForm = routes[authRoute];
  let reads = 0;
  let clears = 0;
  let writes = 0;
  const casSessionStore = {
    supported: true,
    get() { reads += 1; return [cookie]; },
    save() { writes += 1; return false; },
    clear() { clears += 1; return true; },
  };
  routes[authRoute] = (url, request) => {
    if (request.headers.get('cookie') === 'CASTGC=fixture-identity') return redirect(`${LMS}/api/profile?ticket=mock`);
    assert.equal(request.headers.has('cookie'), false);
    return passwordForm();
  };
  const app = harness(context, routes, { loggedIn: false, casSessionStore });
  const result = await app.invoke(['tronclass', 'login', '--remember-cas']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.reused_cas_session, true);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-identity/);
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  assert.ok(!app.trace.some(route => route.startsWith('POST ')));
  const cleared = await app.invoke(['auth', 'cas', 'clear']);
  assert.equal(cleared.payload.data.removed, true);
  assert.equal(clears, 1);
  assert.ok(app.state.session());
  const forced = await app.invoke(['tronclass', 'login', '--remember-cas', '--force']);
  assert.equal(forced.payload.error.code, 'CREDENTIALS_REQUIRED');
  assert.equal(reads, 1);
});

test('a rejected remembered CAS session stops at verification without submitting credentials', async context => {
  const { CookieJar } = require('tough-cookie');
  const cookie = new CookieJar().setCookieSync('CASTGC=fixture-identity; Path=/; Secure; HttpOnly', AUTH_PAGE);
  const routes = casRoutes();
  routes[`GET ${IDENTITY}/authserver/login`] = () =>
    new Response('<p>新设备验证，请完成手机验证</p>', { headers: { 'Content-Type': 'text/html' } });
  const app = harness(context, routes, {
    loggedIn: false,
    saved: { username: 'fixture', password: 'test-password' },
    casSessionStore: {
      supported: true,
      get: () => [cookie],
      save: () => assert.fail('No success means no saved CAS session'),
    },
  });
  const result = await app.invoke(['tronclass', 'login', '--remember-cas']);
  assert.equal(result.payload.error.code, 'AUTH_BROWSER_REQUIRED');
  assert.ok(!app.trace.some(route => route.startsWith('POST ')));
  assert.equal(app.state.session(), null);
});

test('an expired remembered CAS session falls back to the normal credential flow', async context => {
  const { CookieJar } = require('tough-cookie');
  const cookie = new CookieJar().setCookieSync('CASTGC=expired; Path=/; Secure; HttpOnly', AUTH_PAGE);
  const routes = casRoutes();
  const postRoute = `POST ${IDENTITY}/authserver/login`;
  const submit = routes[postRoute];
  routes[postRoute] = (...args) => {
    const response = submit(...args);
    response.headers.append('Set-Cookie', 'CASTGC=fresh; Path=/; Secure; HttpOnly');
    return response;
  };
  const app = harness(context, routes, {
    loggedIn: false,
    saved: { username: 'fixture', password: 'test-password' },
    casSessionStore: {
      supported: true,
      get: () => [cookie],
      save(cookies) {
        assert.deepEqual(cookies.map(value => value.value), ['fresh']);
        return true;
      },
    },
  });
  const result = await app.invoke(['tronclass', 'login', '--remember-cas']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.reused_cas_session, false);
  assert.equal(result.payload.data.cas_session_cached, true);
  assert.equal(app.trace.filter(route => route === postRoute).length, 1);
});

test('credentials set and clear are offline, with hidden password input', async context => {
  const app = harness(context, {}, { loggedIn: false });
  const answers = ['fixture', 'password from terminal'];
  const result = await app.invoke(['auth', 'credentials', 'set'], {
    raw: true,
    io: {
      interactive: true,
      ask: async (_message, secret) => {
        assert.equal(Boolean(secret), answers.length === 1);
        return answers.shift();
      },
    },
  });
  assert.equal(result.exit, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /password from terminal|fixture/);
  assert.deepEqual(app.stored(), { username: 'fixture', password: 'password from terminal' });
  const removed = await app.invoke(['auth', 'credentials', 'clear']);
  assert.equal(removed.payload.data.removed, true);
  assert.equal(app.stored(), null);
  assert.deepEqual(app.trace, []);
});

test('login uses saved credentials but an explicit environment pair takes precedence', async context => {
  const saved = { username: 'fixture', password: 'stored-password' };
  const app = harness(context, casRoutes(), { loggedIn: false, saved });
  assert.equal((await app.invoke(['tronclass', 'login', '--force'])).exit, 0);
  const override = harness(context, casRoutes(), {
    loggedIn: false, saved: { username: 'different-user', password: 'stored-password' },
    env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  assert.equal((await override.invoke(['tronclass', 'login', '--force'])).exit, 0);
  const partial = harness(context, {}, {
    loggedIn: false, saved, env: { CSUCLI_USERNAME: 'different-user' },
  });
  const rejected = await partial.invoke(['tronclass', 'login', '--force']);
  assert.equal(rejected.payload.error.code, 'CREDENTIALS_INCOMPLETE');
  assert.deepEqual(partial.trace, []);
});

test('a rejected saved credential can be updated with a single confirmed retry', async context => {
  const routes = casRoutes();
  const postRoute = `POST ${IDENTITY}/authserver/login`;
  const accepted = routes[postRoute];
  let attempts = 0;
  routes[postRoute] = (...args) => {
    if (++attempts > 1) return accepted(...args);
    return new Response(`${loginForm}<p>用户名或密码错误</p>`, {
      headers: { 'content-type': 'text/html' },
    });
  };
  const app = harness(context, routes, {
    loggedIn: false, saved: { username: 'fixture', password: 'old-password' },
  });
  const result = await app.invoke(['tronclass', 'login'], {
    raw: true, answers: ['y', 'fixture', 'new-password'],
  });
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(attempts, 2);
  assert.deepEqual(app.stored(), { username: 'fixture', password: 'new-password' });
  assert.doesNotMatch(result.stdout + result.stderr + result.notes.join('\n'), /old-password|new-password/);
});

test('an unsuccessful retry does not overwrite saved credentials or ask a third time', async context => {
  const routes = casRoutes();
  routes[`POST ${IDENTITY}/authserver/login`] = () => new Response('<p>用户名或密码错误</p>', {
    headers: { 'content-type': 'text/html' },
  });
  const saved = { username: 'fixture', password: 'old-password' };
  const app = harness(context, routes, { loggedIn: false, saved });
  const result = await app.invoke(['tronclass', 'login'], {
    raw: true, answers: ['y', 'fixture', 'incorrect-update'],
  });
  assert.equal(result.exit, 4);
  assert.equal(result.prompts.length, 3);
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 2);
  assert.deepEqual(app.stored(), saved);
});

test('a rate-limited login never prompts for replacement credentials or retries', async context => {
  const routes = casRoutes();
  routes[`POST ${IDENTITY}/authserver/login`] = () => new Response('<p>用户名或密码错误</p>', {
    status: 429, headers: { 'content-type': 'text/html' },
  });
  const saved = { username: 'fixture', password: 'saved-password' };
  const app = harness(context, routes, { loggedIn: false, saved });
  const result = await app.invoke(['tronclass', 'login', '--diagnose'], { raw: true, answers: [] });
  assert.equal(result.exit, 4);
  assert.deepEqual(result.prompts, []);
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);
  assert.ok(result.notes.some(note => note.includes('"status":429')));
  assert.deepEqual(app.stored(), saved);
});

test('platform config accepts only the CSU LMS origin without using the network', async context => {
  const app = harness(context, {}, { loggedIn: false });
  const refused = await app.invoke(['tronclass', 'config', 'set-url', 'https://not-the-school.example']);
  assert.equal(refused.exit, 2);
  assert.ok(!fs.existsSync(app.state.configFile));
  const saved = await app.invoke(['tronclass', 'config', 'set-url', `${LMS}/`]);
  assert.equal(saved.payload.data.base_url, LMS);
  assert.equal(app.state.configuredUrl(), LMS);
  assert.deepEqual(app.trace, []);
});

test('CAS browser flow persists only the LMS session and remote logout clears it', async context => {
  const routes = casRoutes();
  routes[routeKey('POST', '/api/logout')] = (_, request) => {
    assert.equal(request.headers.get('cookie'), 'session=issued-cookie');
    assert.equal(request.headers.get('x-session-id'), 'issued-session-id');
    return empty(204);
  };
  const app = harness(context, routes, {
    loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const login = await app.invoke(['tronclass', 'login']);
  assert.equal(login.exit, 0, login.stdout);
  assert.equal(login.payload.data.local_session, true);
  assert.doesNotMatch(login.stdout, /fixture-user|issued-cookie|test-password/);
  assert.equal(app.state.session().cookies.length, 1);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(app.directory, 'sessions', 'tronclass.json')).mode & 0o777, 0o600);
  }
  const logout = await app.invoke(['tronclass', 'logout', '--remote', '--yes']);
  assert.equal(logout.payload.data.removed, true);
  assert.equal(app.state.session(), null);
});

test('CAS upgrades the known broker-to-login redirect without sending any HTTP requests', async context => {
  const routes = casRoutes({ loginTarget: AUTH_PAGE.replace('https:', 'http:') });
  const app = harness(context, routes, {
    loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const result = await app.invoke(['tronclass', 'login'], { raw: true });
  assert.equal(result.exit, 0, result.stderr);
  assert.match(result.notes.join('\n'), /正在连接学校统一身份认证/);
  assert.ok(app.trace.every(route => route.split(' ')[1].startsWith('https:')));
  assert.ok(app.state.session());
});

test('CAS handles the Keycloak broker with the restricted legacy HTTPS upgrades', async context => {
  const broker = new URL('/auth/realms/csu/', BROKER);
  const login = new URL('protocol/cas/login', broker).href;
  const brokerLogin = new URL('broker/cas-client/login', broker).href;
  const callback = new URL('broker/cas-client/endpoint', broker).href;
  const legacyLogin = `http://ca.csu.edu.cn/authserver/login?service=${encodeURIComponent(callback)}`;
  const routes = casRoutes({ loginTarget: legacyLogin, captchaAsText: true });
  const profileRoute = routeKey('GET', '/api/profile');
  const existingProfile = routes[profileRoute];
  routes[profileRoute] = (url, request) => url.searchParams.has('ticket') ? existingProfile(url, request) : redirect(login);
  routes[`GET ${login}`] = () => redirect(brokerLogin, 303);
  routes[`GET ${brokerLogin}`] = routes[`GET ${BROKER}`];
  routes[`POST ${IDENTITY}/authserver/login`] = url => {
    assert.equal(url.searchParams.get('service'), callback);
    return redirect(`${callback}?ticket=fixture`);
  };
  routes[`GET ${callback}`] = () => redirect(`${LMS.replace('https:', 'http:')}/api/profile?ticket=fixture`);
  const app = harness(context, routes, {
    loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const result = await app.invoke(['tronclass', 'login']);
  assert.equal(result.exit, 0, result.stdout);
  assert.ok(app.trace.includes(`GET ${login}`));
  assert.ok(app.trace.includes(`GET ${callback}`));
  assert.ok(app.trace.every(request => !request.includes('http://')));
});

test('CAS follows the registered profile callback over HTTPS without replaying the password', async context => {
  const callback = new URL(`${LMS}/api/profile?ticket=private-fixture-ticket`);
  callback.protocol = 'http:';
  const routes = casRoutes();
  const replyProfile = routes[routeKey('GET', '/api/profile')];
  routes[`POST ${IDENTITY}/authserver/login`] = () => redirect(`${BROKER}/return`);
  routes[`GET ${BROKER}/return`] = (_, request) => {
    assert.equal(request.headers.get('Origin'), null);
    assert.equal(request.headers.get('Referer'), null);
    assert.equal(request.body, undefined);
    return redirect(callback.href);
  };
  routes[routeKey('GET', '/api/profile')] = (url, request) => {
    if (url.searchParams.has('ticket')) {
      assert.equal(url.searchParams.get('ticket'), 'private-fixture-ticket');
      assert.equal(request.body, undefined);
    }
    return replyProfile(url, request);
  };
  const app = harness(context, routes, {
    loggedIn: false, saved: { username: 'fixture', password: 'fixture-password' },
  });
  const result = await app.invoke(['tronclass', 'login', '--diagnose']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.session_state, 'verified');
  assert.ok(app.state.session());
  assert.ok(app.trace.every(route => route.split(' ')[1].startsWith('https:')));
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);
  assert.ok(result.notes.some(note => note.includes('"redirect":"legacy_platform"')));
  assert.doesNotMatch(result.notes.join('\n'), /private-fixture-ticket|fixture-password/);
});

test('CAS verifies a session after the service consumes the ticket and redirects again', async context => {
  const routes = casRoutes();
  routes[`POST ${IDENTITY}/authserver/login`] = () => redirect(`${BROKER}/return`);
  routes[`GET ${BROKER}/return`] = () => redirect(`${LMS.replace('https:', 'http:')}/api/profile?ticket=fixture`);
  const profileRoute = routeKey('GET', '/api/profile');
  routes[profileRoute] = (url, request) => {
    if (url.searchParams.has('ticket')) {
      return new Response(null, { status: 302, headers: {
        'set-cookie': 'session=fixture-session; Secure; HttpOnly; Path=/',
        location: `${LMS.replace('https:', 'http:')}/unknown-landing?private=fixture`,
      } });
    }
    assert.equal(url.search, '');
    if (!request.headers.has('cookie')) return redirect(BROKER);
    assert.equal(request.headers.get('cookie'), 'session=fixture-session');
    return json(profile);
  };
  const app = harness(context, routes, {
    loggedIn: false, saved: { username: 'fixture', password: 'fixture-password' },
  });
  const result = await app.invoke(['tronclass', 'login', '--diagnose']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.session_state, 'verified');
  assert.equal(app.state.session().cookies.length, 1);
  assert.equal(app.trace.at(-1), profileRoute);
  assert.equal(app.trace.filter(route => route === profileRoute).length, 3);
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);
  assert.ok(result.notes.some(note => note.includes('"stage":"profile_verify"')));
});

test('a profile verification redirect is not followed and does not create a local session', async context => {
  const routes = casRoutes();
  const profileRoute = routeKey('GET', '/api/profile');
  routes[profileRoute] = (url, request) => {
    if (url.searchParams.has('ticket')) {
      return new Response(null, { status: 302, headers: {
        'set-cookie': 'session=fixture-session; Secure; HttpOnly; Path=/',
        location: `${LMS.replace('https:', 'http:')}/api/profile`,
      } });
    }
    return redirect(request.headers.has('cookie') ? `${BROKER}/unexpected` : BROKER);
  };
  const app = harness(context, routes, {
    loggedIn: false, saved: { username: 'fixture', password: 'fixture-password' },
  });
  const result = await app.invoke(['tronclass', 'login']);
  assert.equal(result.payload.error.code, 'AUTH_FAILED');
  assert.equal(app.state.session(), null);
  assert.equal(app.trace.at(-1), profileRoute);
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);
});

test('CAS blocks legacy service redirects outside the expected callback and phase', async context => {
  const httpProfile = `${LMS.replace('https:', 'http:')}/api/profile?ticket=fixture`;
  const wrongPath = httpProfile.replace('/api/profile', '/different');
  for (const [source, target] of [
    [`GET ${BROKER}`, httpProfile],
    [`GET ${BROKER}/return`, wrongPath],
    [`POST ${IDENTITY}/authserver/login`, httpProfile],
  ]) {
    const routes = casRoutes();
    routes[`POST ${IDENTITY}/authserver/login`] = () => redirect(`${BROKER}/return`);
    routes[source] = () => redirect(target);
    const app = harness(context, routes, {
      loggedIn: false, saved: { username: 'fixture', password: 'fixture-password' },
    });
    const result = await app.invoke(['tronclass', 'login']);
    assert.equal(result.payload.error.code, 'CAS_DESTINATION_BLOCKED');
    assert.ok(app.trace.every(route => route.split(' ')[1].startsWith('https:')));
    assert.equal(app.state.session(), null);
  }
});

test('CAS refuses other HTTP redirects, including a login link not issued by the broker', async context => {
  const legacyPage = AUTH_PAGE.replace('https:', 'http:');
  for (const [from, target] of [
    [routeKey('GET', '/api/profile'), legacyPage],
    [`GET ${BROKER}`, 'http://ca.csu.edu.cn:8080/authserver/login'],
    [`GET ${BROKER}`, 'http://ca.csu.edu.cn/authserver/other'],
    [`GET ${BROKER}`, 'http://other.example/authserver/login'],
  ]) {
    const routes = casRoutes();
    routes[from] = () => redirect(target);
    const app = harness(context, routes, {
      loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
    });
    const result = await app.invoke(['tronclass', 'login']);
    assert.equal(result.payload.error.code, 'CAS_DESTINATION_BLOCKED');
    assert.ok(app.trace.every(route => route.startsWith('GET https:')));
    assert.equal(app.state.session(), null);
  }
});

test('CAPTCHA requires manual entry and never posts without it', async context => {
  const env = { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' };
  const routes = casRoutes({ requiresCaptcha: true, captchaAsText: true });
  const login = `${IDENTITY}/authserver/login`;
  const submit = routes[`POST ${login}`];
  routes[`GET ${login}`] = () => new Response(loginForm, { headers: {
    'Content-Type': 'text/html', 'Set-Cookie': 'JSESSIONID=fixture-form; Path=/authserver; Secure; HttpOnly',
  } });
  routes[`GET ${IDENTITY}/authserver/getCaptcha.htl`] = (_, request) => {
    assert.equal(request.headers.get('Cookie'), 'JSESSIONID=fixture-form');
    return new Response('image fixture', { headers: {
      'Content-Type': 'image/png', 'Set-Cookie': 'JSESSIONID=fixture-captcha; Path=/authserver; Secure; HttpOnly',
    } });
  };
  routes[`POST ${login}`] = (url, request) => {
    assert.equal(request.headers.get('Cookie'), 'JSESSIONID=fixture-captcha');
    return submit(url, request);
  };
  const app = harness(context, routes, { loggedIn: false, env });
  const blocked = await app.invoke(['tronclass', 'login'], {
    io: { interactive: true, note() {}, captcha: () => assert.fail('No CAPTCHA in JSON mode') },
  });
  assert.equal(blocked.payload.error.code, 'CAPTCHA_REQUIRED');
  assert.match(blocked.payload.error.message, /交互终端运行 csucli tronclass login/);
  assert.ok(!app.trace.some(key => key.startsWith('POST ') || key.includes('getCaptcha.htl')));

  const completed = await app.invoke(['tronclass', 'login'], {
    raw: true,
    io: {
      interactive: true,
      note() {},
      async captcha(image) {
        assert.equal(image.toString(), 'image fixture');
        return 'manual-code';
      },
    },
  });
  assert.equal(completed.exit, 0, completed.stderr);
});

test('CAS reports recognized 401 causes without returning upstream HTML or retrying', async context => {
  const postRoute = `POST ${IDENTITY}/authserver/login`;
  for (const [tip, code, message] of [
    ['图形验证码校验失败', 'CAS_CAPTCHA_REJECTED', /验证码错误或过期/],
    ['登录会话已经过期', 'CAS_LOGIN_FLOW_EXPIRED', /登录会话已失效/],
    ['认证失败', 'AUTH_FAILED', /HTTP 401.*未识别到具体拒绝原因/],
  ]) {
    const routes = casRoutes();
    routes[postRoute] = () => new Response(
      `${loginForm}<div id="showErrorTip">${tip} fixture-private-detail</div><p>用户名或密码错误</p>`,
      { status: 401, headers: { 'Content-Type': 'text/html' } },
    );
    const app = harness(context, routes, {
      loggedIn: false, saved: { username: 'fixture', password: 'test-password' },
    });
    const result = await app.invoke(['tronclass', 'login', '--diagnose']);
    assert.equal(result.exit, 4);
    assert.equal(result.payload.error.code, code);
    assert.match(result.payload.error.message, message);
    assert.doesNotMatch(result.stdout + result.notes.join('\n'), /fixture-private-detail|test-password/);
    const rejection = result.notes.find(note => note.includes('"stage":"cas_rejection"'));
    assert.deepEqual(rejection && JSON.parse(rejection.slice('[auth] '.length)), code === 'AUTH_FAILED' ? {
      stage: 'cas_rejection', has_password_form: true, has_error_hint: true,
    } : undefined);
    const interactive = await app.invoke(['tronclass', 'login'], { raw: true, answers: [] });
    assert.equal(interactive.exit, 4);
    assert.match(interactive.stderr, message);
    assert.deepEqual(interactive.prompts, []);
    assert.equal(app.trace.filter(route => route === postRoute).length, 2);
    assert.equal(app.state.session(), null);
  }
});

test('a redirected CAPTCHA image is not opened and the password is not submitted', async context => {
  const routes = casRoutes({ requiresCaptcha: true });
  routes[`GET ${IDENTITY}/authserver/getCaptcha.htl`] = () => redirect(`${IDENTITY}/other`);
  const app = harness(context, routes, {
    loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const result = await app.invoke(['tronclass', 'login'], {
    raw: true, io: { interactive: true, note() {}, captcha: () => assert.fail('No preview after redirect') },
  });
  assert.equal(result.exit, 4);
  assert.match(result.stderr, /无法获取学校验证码图片/);
  assert.equal(app.trace.at(-1), `GET ${IDENTITY}/authserver/getCaptcha.htl`);
  assert.ok(!app.trace.some(key => key.startsWith('POST ')));
});

test('CAS accepts JSON labeled text/plain when no image CAPTCHA is required', async context => {
  const app = harness(context, casRoutes({ captchaAsText: true }), {
    loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const result = await app.invoke(['tronclass', 'login']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.session_state, 'verified');
  assert.ok(!app.trace.some(route => route.includes('getCaptcha.htl')));
});

test('invalid CAPTCHA metadata fails before submitting a password', async context => {
  for (const body of ['not-json', '{"isNeed":"false"}']) {
    const routes = casRoutes();
    routes[`GET ${IDENTITY}/authserver/checkNeedCaptcha.htl`] = () => new Response(body);
    const app = harness(context, routes, {
      loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
    });
    const result = await app.invoke(['tronclass', 'login']);
    assert.equal(result.exit, 4);
    assert.equal(result.payload.error.code, 'CAS_CAPTCHA_CHECK_FAILED');
    assert.equal(result.payload.error.action_url, 'https://ca.csu.edu.cn/authserver/login');
    assert.ok(app.trace.every(route => !route.startsWith('POST ')));
    assert.equal(app.state.session(), null);
  }
});

test('a phone challenge links directly to CSU unified authentication without leaking challenge state', async context => {
  const challenge = new URL('/fixture/verify-phone?state=fixture-private-state', IDENTITY);
  const routes = casRoutes({ captchaAsText: true });
  routes[`POST ${IDENTITY}/authserver/login`] = () => redirect(challenge.href);
  routes[`GET ${challenge.origin}${challenge.pathname}`] = () =>
    new Response('<h1>新设备登录，需要手机验证</h1><p>fixture-private-phone</p>', {
      headers: { 'content-type': 'text/html;charset=UTF-8' },
    });
  const app = harness(context, routes, {
    loggedIn: false, saved: { username: 'fixture', password: 'test-password' },
  });
  const result = await app.invoke(['tronclass', 'login', '--diagnose']);
  assert.equal(result.exit, 4);
  assert.equal(result.payload.error.code, 'AUTH_BROWSER_REQUIRED');
  assert.equal(result.payload.error.action_url, 'https://ca.csu.edu.cn/authserver/login');
  assert.doesNotMatch(result.stdout, /fixture-private|test-password/);
  assert.doesNotMatch(result.notes.join('\n'), /fixture-private|test-password|fixture|https:/);
  assert.ok(result.notes.some(note => note.includes('"stage":"password_submit"')));
  assert.equal(app.state.session(), null);
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);

  const text = await app.invoke(['tronclass', 'login'], { raw: true, answers: [] });
  assert.match(text.stderr, /中南大学统一身份认证/);
  assert.ok(text.stderr.includes('官方浏览器入口：https://ca.csu.edu.cn/authserver/login\n'));
  assert.doesNotMatch(text.stderr, /lms\.csu\.edu\.cn/);
  assert.doesNotMatch(text.stderr, /fixture-private|test-password/);
  assert.deepEqual(text.prompts, []);
});

test('a rejected password page is not reported as a phone verification challenge', async context => {
  const routes = casRoutes();
  routes[`POST ${IDENTITY}/authserver/login`] = () => new Response(`${loginForm}<p>认证失败</p>`, {
    headers: { 'content-type': 'text/html' },
  });
  const app = harness(context, routes, {
    loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const result = await app.invoke(['tronclass', 'login']);
  assert.equal(result.exit, 4);
  assert.equal(result.payload.error.code, 'AUTH_FAILED');
  assert.equal(app.state.session(), null);
});

test('CAS does not forward the password form on a cross-origin redirect', async context => {
  const routes = casRoutes();
  routes[`POST ${IDENTITY}/authserver/login`] = () => redirect(`${LMS}/api/profile`, 307);
  const app = harness(context, routes, {
    loggedIn: false, env: { CSUCLI_USERNAME: 'fixture', CSUCLI_PASSWORD: 'test-password' },
  });
  const result = await app.invoke(['tronclass', 'login']);
  assert.equal(result.payload.error.code, 'CAS_DESTINATION_BLOCKED');
  assert.equal(app.trace.filter(item => item.startsWith('POST ')).length, 1);
  assert.equal(app.state.session(), null);
});

test('CAS never reposts the password even if redirected back to the same form', async context => {
  const routes = casRoutes();
  routes[`POST ${IDENTITY}/authserver/login`] = () => redirect(AUTH_PAGE, 307);
  const app = harness(context, routes, {
    loggedIn: false, saved: { username: 'fixture', password: 'fixture-password' },
  });
  const result = await app.invoke(['tronclass', 'login']);
  assert.equal(result.payload.error.code, 'CAS_DESTINATION_BLOCKED');
  assert.equal(app.trace.filter(route => route.startsWith('POST ')).length, 1);
  assert.equal(app.state.session(), null);
});

test('courses are paginated, active filter works, and expired sessions map to a stable error', async context => {
  const app = harness(context, courseRoutes());
  const result = await app.invoke(['tronclass', 'courses', 'list', '--active']);
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(result.payload.data.map(row => row.id), [17]);
  assert.equal(app.trace.length, 3);
  const expired = harness(context, { [routeKey('GET', '/api/profile')]: () => empty(401) });
  const status = await expired.invoke(['tronclass', 'status', '--verify']);
  assert.equal(status.payload.error.code, 'AUTH_EXPIRED');
});

test('homework detail includes personal submission and history', async context => {
  const app = harness(context, {
    [routeKey('GET', '/api/activities/71')]: () => json({ ...activity, data: { description: '<p>说明</p>' } }),
    [routeKey('GET', '/api/profile')]: () => json(profile),
    [routeKey('GET', '/api/course/activities/71/students/12/submission')]: () => json({ id: 31, comment: '本人记录' }),
    [routeKey('GET', '/api/activities/71/students/12/submission_list')]: () => json({ list: [{ id: 30 }] }),
  });
  const result = await app.invoke(['tronclass', 'homework', 'show', '71', '--history']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.submission.id, 31);
  assert.equal(result.payload.data.history[0].id, 30);
});

test('homework retract previews and retracts a submitted homework once after confirmation', async context => {
  const app = harness(context, {
    [routeKey('GET', '/api/activities/71')]: () => json({ ...activity, data: { allow_retract: true } }),
    [routeKey('GET', '/api/profile')]: () => json(profile),
    [routeKey('GET', '/api/course/activities/71/students/12/submission')]: () => json({
      id: 31, is_draft: false, submitted_at: '2026-12-20T11:00:00Z',
      uploads: [{ id: 1, name: 'fixture-report.docx' }],
    }),
    [routeKey('PUT', '/api/submissions/31/retract')]: (_, request) => {
      assert.equal(request.body, '{}');
      return empty(200);
    },
  });
  const base = ['tronclass', 'homework', 'retract', '71'];
  const preview = await app.invoke([...base, '--dry-run']);
  assert.equal(preview.exit, 0, preview.stdout);
  assert.equal(preview.payload.data.dry_run, true);
  assert.equal(preview.payload.data.submission_id, 31);
  assert.ok(!app.trace.some(item => item.startsWith('PUT ')));
  const blocked = await app.invoke(base);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.ok(!app.trace.some(item => item.startsWith('PUT ')));
  const done = await app.invoke([...base, '--yes']);
  assert.equal(done.exit, 0, done.stdout);
  assert.equal(done.payload.data.status, 'retracted');
  assert.equal(done.payload.data.submission_id, 31);
  assert.equal(app.trace.filter(item => item === routeKey('PUT', '/api/submissions/31/retract')).length, 1);
});

test('homework retract refuses when disallowed and makes no write request', async context => {
  for (const [activityData, submission] of [
    [{ allow_retract: false }, { id: 31, is_draft: false }],
    [{ allow_retract: true }, { id: 31, is_draft: false, can_retract: false }],
  ]) {
    const app = harness(context, {
      [routeKey('GET', '/api/activities/71')]: () => json({ ...activity, data: activityData }),
      [routeKey('GET', '/api/profile')]: () => json(profile),
      [routeKey('GET', '/api/course/activities/71/students/12/submission')]: () => json(submission),
    });
    const result = await app.invoke(['tronclass', 'homework', 'retract', '71', '--yes']);
    assert.equal(result.exit, 2);
    assert.equal(result.payload.error.code, 'RETRACT_NOT_ALLOWED');
    assert.ok(!app.trace.some(item => item.startsWith('PUT ')));
  }
});

test('homework retract does not write for draft or missing submissions', async context => {
  for (const [submission, code] of [
    [{ id: 31, is_draft: true }, 'ALREADY_DRAFT'],
    [null, 'NO_SUBMISSION'],
  ]) {
    const app = harness(context, {
      [routeKey('GET', '/api/activities/71')]: () => json({ ...activity, data: { allow_retract: true } }),
      [routeKey('GET', '/api/profile')]: () => json(profile),
      [routeKey('GET', '/api/course/activities/71/students/12/submission')]: () => submission ? json(submission) : empty(404),
    });
    const result = await app.invoke(['tronclass', 'homework', 'retract', '71', '--yes']);
    assert.equal(result.payload.error.code, code);
    assert.ok(!app.trace.some(item => item.startsWith('PUT ')));
  }
});

test('exam detail includes the personal submission summaries without returning papers', async context => {
  const app = harness(context, {
    [routeKey('GET', '/api/exams/25')]: () => json({ id: 25, title: '样例考试', total_points: 100 }),
    [routeKey('GET', '/api/exams/25/submissions')]: () => json({
      submissions: [{ id: 11, final_score: 86, submit_method_text: '手动', subjects: [{ id: 31 }] }],
    }),
  });
  const result = await app.invoke(['tronclass', 'exams', 'show', '25']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.assessment.total_points, 100);
  const [summary] = result.payload.data.submissions;
  assert.equal(summary.score, 86);
  assert.equal(summary.method, '手动');
  assert.ok(!('subjects' in summary));
});

test('dry-run and missing confirmation make no homework write requests', async context => {
  const app = harness(context, { [routeKey('GET', '/api/activities/71')]: () => json(activity) });
  const args = ['tronclass', 'homework', 'submit', '71', '--comment', '本人作业'];
  const preview = await app.invoke([...args, '--dry-run']);
  assert.equal(preview.payload.data.dry_run, true);
  const blocked = await app.invoke(args);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.ok(app.trace.every(item => item.startsWith('GET ')));
});

for (const storage of ['local', 'qiniu', 's3-old', 's3-new']) {
  test(`uploads and submits a confirmed attachment via ${storage}`, async context => {
    const sameOrigin = storage === 'local';
    const binary = storage.startsWith('s3');
    const host = sameOrigin ? LMS : binary ? 'https://storage.example' : 'https://up.qbox.me';
    const routes = {
      [routeKey('GET', '/api/activities/71')]: () => json(activity),
      [routeKey('POST', '/api/uploads')]: (_, request) => {
        assert.deepEqual(JSON.parse(request.body), { name: 'my-note.txt', size: 10, parent_type: null, parent_id: 0 });
        return json({
          id: 98, upload_url: `${host}/files/98`, key: 'mock-key',
          ...(binary ? { storage_type: 'S3', transcoder: 'WRPC' } : {}),
        }, 201);
      },
      [routeKey('GET', '/api/uptoken')]: url => {
        assert.equal(url.searchParams.get('key'), 'mock-key');
        return json({ uptoken: 'mock-upload-token' });
      },
      [`${binary ? 'PUT' : 'POST'} ${host}/files/98`]: async (_, request) => {
        assert.equal(request.headers.has('cookie'), sameOrigin);
        assert.equal(request.headers.has('x-session-id'), sameOrigin);
        const file = binary ? request.body : request.body.get('file');
        assert.equal(await file.text(), 'my content');
        if (storage === 'qiniu') assert.equal(request.body.get('token'), 'mock-upload-token');
        return empty(200);
      },
      [routeKey('GET', '/d/version')]: () => new Response(storage === 's3-new' ? '1.82.0' : '1.80.1'),
      [routeKey('POST', storage === 's3-new' ? '/api/uploads/98/callback' : '/internal-api/upload/callback/98')]: () => empty(204),
      [routeKey('POST', '/api/course/activities/71/submissions')]: (_, request) => {
        assert.deepEqual(JSON.parse(request.body), { comment: '', is_draft: false, slides: [], uploads: [98] });
        return empty(201);
      },
    };
    const app = harness(context, routes);
    const file = path.join(app.directory, 'my-note.txt');
    fs.writeFileSync(file, 'my content');
    const result = await app.invoke(['tronclass', 'homework', 'submit', '71', '--file', file, '--yes']);
    assert.equal(result.exit, 0, result.stdout);
    assert.deepEqual(result.payload.data.uploaded_files, [{ id: 98, name: 'my-note.txt', size: 10 }]);
    if (binary) assert.equal(app.trace.some(item => item.includes('/callback')), true);
  });
}

test('lists active courses only by default, with options for history and all courses', async context => {
  const routes = courseRoutes();
  routes[routeKey('GET', '/api/course/17/student/12/rollcalls')] = () =>
    json({ rollcalls: [{ rollcall: { id: 9, title: '本人记录' }, student_status: 'on_call' }] });
  routes[routeKey('GET', '/api/course/18/student/12/rollcalls')] = () => json({ rollcalls: [] });
  const app = harness(context, routes);
  const result = await app.invoke(['tronclass', 'rollcall', 'list', '--history']);
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data[0].id, 9);
  assert.ok(app.trace.every(item => !item.includes('/18/')));
  await app.invoke(['tronclass', 'rollcall', 'list', '--history', '--all-courses']);
  assert.ok(app.trace.some(item => item.includes('/18/')));
});

test('check-in sends one request per confirmed user action and reuses its device ID', async context => {
  const deviceIds = new Set();
  const routes = Object.fromEntries([
    ['number', { numberCode: '0123' }],
    ['qr', { data: 'mock-qr' }],
    ['self_registration', {}],
  ].map(([mode, fields]) => [routeKey('PUT', `/api/rollcall/61/answer_${mode}_rollcall`), (_, request) => {
    const { deviceId, ...payload } = JSON.parse(request.body);
    deviceIds.add(deviceId);
    assert.deepEqual(payload, fields);
    return json(mode === 'qr' ? { status: 'on_call' } : {});
  }]));
  const app = harness(context, routes);
  const head = ['tronclass', 'rollcall', 'checkin'];
  const blocked = await app.invoke([...head, '61', '--self']);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(app.trace, []);
  const cases = [
    ['61', '--code', '0123'],
    ['--qr-json', '{"rollcallId":61,"data":"mock-qr"}'],
    ['61', '--self'],
  ];
  for (const args of cases) {
    const result = await app.invoke([...head, ...args, '--yes']);
    assert.equal(result.exit, 0, result.stdout);
    assert.equal(result.payload.data.rollcall_id, 61);
  }
  assert.equal(app.trace.length, 3);
  assert.equal(deviceIds.size, 1);
  assert.match([...deviceIds][0], /^[a-f0-9-]{36}$/);
});

const question = { id: 501, type: 'single_selection', description: '<p>样例选择题</p>', options: [{ id: 6, content: '文字项' }] };
const testPaper = { exam_paper_instance_id: 81, subjects: [question] };
const examCommand = ['tronclass', 'exams', 'take', '25'];

function makeupExam(overrides = {}) {
  return {
    id: 29,
    title: '样例考试-补考',
    published: true,
    is_closed: false,
    is_in_progress: true,
    start_time: '2026-12-19T00:00:00Z',
    end_time: '2027-01-01T00:00:00Z',
    submit_times: 1,
    ...overrides,
  };
}

function examWithMakeup({ record = {}, exam = {}, wrapper = {} } = {}) {
  return {
    id: 25,
    title: '样例考试',
    published: true,
    is_closed: true,
    is_closed_for_examinee: true,
    is_in_progress: false,
    start_time: '2026-12-01T00:00:00Z',
    end_time: '2026-12-02T00:00:00Z',
    submit_times: 3,
    submitted_times: 1,
    makeup_exam_paper: { id: 29 },
    make_up_record: {
      closed_time: '2027-01-01T00:00:00Z',
      exam_paper_type: 'makeup_exam',
      is_processing: true,
      has_submitted: false,
      has_temporary_submission: false,
      makeup_exam_id: 29,
      makeup_exam: makeupExam(exam),
      ...record,
    },
    ...wrapper,
  };
}

test('exam mode refuses non-interactive and restricted exams before fetching the paper', async context => {
  const app = harness(context, {
    [routeKey('GET', '/api/exams/25')]: () => json({ id: 25, is_in_progress: true, settings: { enable_invigilation: true } }),
  });
  const nonInteractive = await app.invoke([...examCommand, '--yes']);
  assert.equal(nonInteractive.payload.error.code, 'INTERACTIVE_REQUIRED');
  assert.deepEqual(app.trace, []);
  const blocked = await app.invoke([...examCommand, '--yes'], { raw: true, answers: [] });
  assert.equal(blocked.exit, 4);
  assert.match(blocked.stderr, /官方客户端/);
  assert.deepEqual(app.trace, [routeKey('GET', '/api/exams/25')]);
  assert.deepEqual(blocked.prompts, []);
});

test('a pre-existing exam draft is not resumed or overwritten', async context => {
  const app = harness(context, {
    [routeKey('GET', '/api/exams/25')]: () => json({ id: 25, is_in_progress: true }),
    [routeKey('GET', '/api/exams/25/submissions/storage')]: () => json({ id: 32 }),
  });
  const result = await app.invoke([...examCommand, '--yes'], { raw: true, answers: [] });
  assert.equal(result.exit, 1);
  assert.match(result.stderr, /临时答卷/);
  assert.equal(app.trace.length, 2);
  assert.deepEqual(result.prompts, []);
});

test('ordinary exam reads a manual response, confirms submission, and clears the draft', async context => {
  let draft;
  const storage = '/api/exams/25/submissions/storage';
  const app = harness(context, {
    [routeKey('GET', '/api/exams/25')]: () => json({ id: 25, published: true, is_in_progress: true }),
    [routeKey('GET', '/api/exams/25/distribute')]: () => json(testPaper),
    [routeKey('GET', storage)]: () => draft ? json(draft) : empty(404),
    [routeKey('POST', storage)]: (_, request) => {
      assert.deepEqual(JSON.parse(request.body).subjects[0].answer_option_ids, []);
      draft = { id: 32 };
      return empty(201);
    },
    [routeKey('POST', '/api/exams/25/submissions')]: (_, request) => {
      assert.deepEqual(JSON.parse(request.body), {
        exam_paper_instance_id: 81, examFinished: true,
        subjects: [{ subject_id: 501, answer_option_ids: [6] }],
      });
      return empty(201);
    },
    [routeKey('DELETE', storage)]: () => { draft = null; return empty(204); },
  });
  const result = await app.invoke(examCommand, { raw: true, answers: ['y', '1', 'y'] });
  assert.equal(result.exit, 0, result.stderr);
  assert.match(result.stdout, /已交卷/);
  assert.equal(result.prompts.length, 3);
  assert.equal(draft, null);
});

test('exam list and detail expose makeup status and deadline', async context => {
  const routes = courseRoutes();
  routes[routeKey('GET', '/api/courses/17/exams')] = () => json({ exams: [examWithMakeup()] });
  routes[routeKey('GET', '/api/exams/25')] = () => json(examWithMakeup());
  routes[routeKey('GET', '/api/exams/25/submissions')] = () => json({ submissions: [] });
  const app = harness(context, routes);
  const listed = await app.invoke(['tronclass', 'exams', 'list', '17']);
  assert.equal(listed.exit, 0, listed.stderr || listed.stdout);
  const [row] = listed.payload.data;
  assert.equal(row.id, 25);
  assert.equal(row.makeup_id, 29);
  assert.equal(row.makeup_title, '样例考试-补考');
  assert.equal(row.makeup_start_time, '2026-12-19T00:00:00Z');
  assert.equal(row.makeup_end_time, '2027-01-01T00:00:00Z');
  assert.equal(row.makeup_published, true);
  assert.equal(row.makeup_is_closed, false);
  assert.equal(row.makeup_is_in_progress, true);
  assert.equal(row.makeup_is_processing, true);
  assert.equal(row.makeup_submitted, false);
  assert.equal(row.makeup_has_temporary_submission, false);
  assert.ok(!('make_up_record' in row));
  const rawList = await app.invoke(['tronclass', 'exams', 'list', '17'], { raw: true });
  assert.match(rawList.stdout, /makeup_id\tmakeup_end_time\tmakeup_is_closed\tmakeup_submitted/);
  const shown = await app.invoke(['tronclass', 'exams', 'show', '25']);
  assert.equal(shown.exit, 0, shown.stderr || shown.stdout);
  assert.equal(shown.payload.data.assessment.makeup_id, 29);
  assert.equal(shown.payload.data.assessment.makeup_end_time, '2027-01-01T00:00:00Z');
  assert.equal(shown.payload.data.assessment.makeup_submitted, false);
});

for (const [label, requestedId] of [['original', 25], ['makeup', 29]]) {
  test(`exam take resolves an active makeup by ${label} id`, async context => {
    let draft;
    const storage = '/api/exams/29/submissions/storage';
    const app = harness(context, {
      [routeKey('GET', `/api/exams/${requestedId}`)]: () => json(examWithMakeup()),
      [routeKey('GET', '/api/exams/29/distribute')]: () => json(testPaper),
      [routeKey('GET', storage)]: () => draft ? json(draft) : empty(404),
      [routeKey('POST', storage)]: (_, request) => {
        assert.deepEqual(JSON.parse(request.body).subjects[0].answer_option_ids, []);
        draft = { id: 32 };
        return empty(201);
      },
      [routeKey('POST', '/api/exams/29/submissions')]: (_, request) => {
        const data = JSON.parse(request.body);
        assert.equal(data.exam_paper_instance_id, 81);
        assert.deepEqual(data.subjects, [{ subject_id: 501, answer_option_ids: [6] }]);
        return empty(201);
      },
      [routeKey('DELETE', storage)]: () => { draft = null; return empty(204); },
    });
    const result = await app.invoke(['tronclass', 'exams', 'take', String(requestedId)], {
      raw: true, answers: ['y', '1', 'y'],
    });
    assert.equal(result.exit, 0, result.stderr);
    assert.match(result.stdout, /补考已交卷/);
    assert.equal(result.prompts.length, 3);
    assert.equal(draft, null);
    assert.ok(!app.trace.includes(routeKey('GET', '/api/exams/25/distribute')));
    assert.ok(!app.trace.includes(routeKey('POST', '/api/exams/25/submissions')));
    assert.ok(!app.trace.includes(routeKey('GET', '/api/exams/25/submissions/storage')));
  });
}

test('a pre-existing makeup draft is not overwritten', async context => {
  const app = harness(context, {
    [routeKey('GET', '/api/exams/25')]: () => json(examWithMakeup()),
    [routeKey('GET', '/api/exams/29/submissions/storage')]: () => json({ id: 32 }),
  });
  const result = await app.invoke(examCommand, { raw: true, answers: [] });
  assert.equal(result.exit, 1);
  assert.match(result.stderr, /临时答卷/);
  assert.deepEqual(result.prompts, []);
  assert.deepEqual(app.trace, [
    routeKey('GET', '/api/exams/25'),
    routeKey('GET', '/api/exams/29/submissions/storage'),
  ]);
});

test('exam take refuses submitted or inactive makeup records without fetching a paper', async context => {
  for (const [record, pattern] of [
    [{ has_submitted: true }, /已提交/],
    [{ is_processing: false }, /未开放或已结束/],
  ]) {
    const app = harness(context, {
      [routeKey('GET', '/api/exams/25')]: () => json(examWithMakeup({ record })),
    });
    const result = await app.invoke(examCommand, { raw: true, answers: [] });
    assert.equal(result.exit, 4);
    assert.match(result.stderr, pattern);
    assert.deepEqual(result.prompts, []);
    assert.deepEqual(app.trace, [routeKey('GET', '/api/exams/25')]);
  }
});

test('exam take rejects an inactive makeup alias without using the original exam', async context => {
  const wrapper = examWithMakeup({ wrapper: { id: 25, make_up_record: null, makeup_exam_paper: { id: 31 } } });
  const app = harness(context, {
    [routeKey('GET', '/api/exams/31')]: () => json(wrapper),
  });
  const result = await app.invoke(['tronclass', 'exams', 'take', '31'], { raw: true, answers: [] });
  assert.equal(result.exit, 4);
  assert.match(result.stderr, /未开放或不可用/);
  assert.deepEqual(result.prompts, []);
  assert.deepEqual(app.trace, [routeKey('GET', '/api/exams/31')]);
});

test('classroom prompts only for open, unanswered subjects', async context => {
  const root = '/api/classroom/25';
  const open = { ...question, id: 502 };
  const submitted = { ...question, id: 503 };
  const app = harness(context, {
    [routeKey('GET', '/api/classroom-exams/25')]: () =>
      json({ id: 25, status: 'start', published: true, is_quiz_control_by_subject: true }),
    [routeKey('GET', `${root}/distribute`)]: () => json({ ...testPaper, subjects: [question, open, submitted] }),
    [routeKey('GET', '/api/classrooms/25/subjects/status')]: () =>
      json({ results: [{ id: 501, settings: { status: 'finish' } }, ...[502, 503].map(id => ({ id, settings: { status: 'start' } }))] }),
    [routeKey('GET', `${root}/result`)]: () =>
      json({ submission_data: { subjects: [{ subject_id: 503, answer_option_ids: [6] }] } }),
    [routeKey('POST', `${root}/submit/502`)]: (_, request) => {
      const data = JSON.parse(request.body);
      assert.equal(data.exam_paper_instance_id, 81);
      assert.deepEqual(data.subjects, [
        { subject_id: 501, answer_option_ids: [] },
        { subject_id: 502, answer_option_ids: [6] },
        { subject_id: 503, answer_option_ids: [6] },
      ]);
      return empty(200);
    },
  });
  const result = await app.invoke(['tronclass', 'classroom', 'take', '25'], { raw: true, answers: ['y', '1', 'y'] });
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(result.prompts.length, 3);
  assert.equal(app.trace.filter(item => item.startsWith('POST ')).length, 1);
});
