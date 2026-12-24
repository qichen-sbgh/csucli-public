'use strict';

const assert = require('node:assert/strict');
const { createDecipheriv } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');

const origin = 'https://wedsk12.weds.com.cn:8081';
const envelope = data => Response.json({ Code: '600', Data: data });
const account = { orgaId: 10001, userSerial: 'fixture-student', token: 'fixture-token' };
const authenticate = () => Response.json({ code: 600, data: account });
const rank = {
  WeekNow: '第 4 周',
  Rank: [
    { Rq: '2026-03-19', Class: 5, ClassEnd: 0, CourseName: '操作系统', TeachName: '示例教师', ClassRoom: '示例教室' },
    { Rq: '2026-03-18', Class: 3, ClassEnd: 4, CourseName: '软件工程' },
    { Rq: '2026-03-18', Class: '1', ClassEnd: '2', CourseName: '离散数学', account: 'ignored-account' },
  ],
};

function tempDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-kxt-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function invoke(context, args, {
  directory = tempDirectory(context), env = {}, reply, auth = authenticate, login, raw = false, now, io,
} = {}) {
  let stdout = '';
  let stderr = '';
  const requests = [];
  const exit = await run(raw ? args : ['--json', ...args], {
    env: { CSUCLI_DATA_DIR: directory, CSUCLI_KXT_WECHAT_CODE: 'fixture-code', ...env },
    now,
    io,
    credentialStore: { supported: false },
    stdout: { write: text => { stdout += text; } },
    stderr: { write: text => { stderr += text; } },
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      if (url.pathname === '/user/checkIndex') return auth(url, options);
      if (url.pathname === '/api-atd-app/account/loginCheck') return login?.(url, options) ?? Response.error();
      return reply?.(url, options) ?? Response.json({}, { status: 500 });
    },
  });
  return { exit, stdout, stderr, requests, payload: raw || !stdout ? null : JSON.parse(stdout) };
}

test('KXT talks directly to the original service using only the authenticated identity', async context => {
  const result = await invoke(context, ['kxt', 'schedule', 'list', '--week', '4', '--date', '2026-03-18'], {
    env: { CSUCLI_KXT_API_URL: 'https://proxy.example.test/api/v1', CSUCLI_KXT_SESSION: 'unused-token' },
    reply: () => envelope(rank),
  });
  assert.equal(result.exit, 0);
  assert.equal(result.requests.length, 2);
  const [login, { url, options }] = result.requests;
  assert.equal(login.url.origin, origin);
  assert.equal(login.url.pathname, '/user/checkIndex');
  assert.equal(login.url.searchParams.get('code'), 'fixture-code');
  assert.equal(login.url.searchParams.get('client'), 'atd-cloud');
  assert.equal(login.options.method, 'GET');
  assert.equal(login.options.redirect, 'manual');
  assert.equal(login.options.headers.Authorization, undefined);
  assert.equal(url.href, `${origin}/atd/weekRank`);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'manual');
  assert.equal(options.headers.Authorization, 'Token fixture-token');
  assert.deepEqual(JSON.parse(options.body), { orgaId: '10001', userSerial: account.userSerial, filterWeek: 4 });
  assert.equal(result.payload.data.source, 'account');
  assert.equal(result.payload.data.week, 4);
  assert.deepEqual(result.payload.data.courses.map(course => course.course_name), ['离散数学', '软件工程']);
  assert.doesNotMatch(result.stdout, /fixture-token|fixture-code|fixture-student|ignored-account/);
  const current = await invoke(context, ['kxt', 'schedule', 'list'], { reply: () => envelope(rank) });
  assert.equal(current.requests[1].url.href, `${origin}/atd/weekRank`);
  assert.deepEqual(JSON.parse(current.requests[1].options.body), { orgaId: '10001', userSerial: account.userSerial });
  assert.equal(current.payload.data.week, 4);
  assert.equal(current.payload.data.courses.at(-1).end_period, 5);
});

test('KXT shared timetables work offline and do not expose unexpected fields', async context => {
  const folder = tempDirectory(context);
  const file = path.join(folder, '共享 课表.json');
  const exported = await invoke(context, ['kxt', 'schedule', 'list'], { reply: () => envelope(rank) });
  exported.payload.data.courses[0].account = 'not-for-output';
  fs.writeFileSync(file, JSON.stringify(exported.payload));
  const sharedArgs = ['kxt', 'schedule', 'list', '--shared-file', file];
  const result = await invoke(context, [...sharedArgs, '--date', '2026-03-19'], {
    env: { CSUCLI_KXT_WECHAT_CODE: undefined },
  });
  assert.equal(result.exit, 0);
  assert.equal(result.requests.length, 0);
  assert.equal(result.payload.data.source, 'shared_file');
  assert.deepEqual(result.payload.data.courses.map(course => course.course_name), ['操作系统']);
  const incompatible = await invoke(context, [...sharedArgs, '--week', '4']);
  assert.equal(incompatible.payload.error.code, 'INVALID_INPUT');
  assert.equal(incompatible.requests.length, 0);
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, ok: true, data: {} }));
  const malformed = await invoke(context, sharedArgs);
  assert.equal(malformed.payload.error.code, 'INVALID_INPUT');
  assert.equal(malformed.requests.length, 0);
});

test('KXT does not allow an arbitrary account selector', async context => {
  const result = await invoke(context, ['kxt', 'schedule', 'list', '--user', 'other'], { raw: true });
  assert.equal(result.exit, 1);
  assert.equal(result.requests.length, 0);
});

test('KXT queries an explicitly authorized student timetable with the own session token', async context => {
  const result = await invoke(context, ['kxt', 'schedule', 'list', '--student', 'other-fixture'], {
    reply: () => envelope(rank),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.payload.data.student, 'other-fixture');
  assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/user/checkIndex', '/atd/weekRank']);
  const request = result.requests[1];
  assert.deepEqual(JSON.parse(request.options.body), {
    orgaId: '10001', userSerial: 'other-fixture',
  });
  assert.equal(request.options.headers.Authorization, `Token ${account.token}`);
});

test('KXT validates student option and rejects mixing it with a shared timetable', async context => {
  const directory = tempDirectory(context);
  for (const args of [
    ['kxt', 'schedule', 'list', '--student', 'bad id'],
    ['kxt', 'schedule', 'list', '--shared-file', path.join(directory, 'share.json'), '--student', 'other-fixture'],
  ]) {
    const result = await invoke(context, args);
    assert.equal(result.payload.error.code, 'INVALID_INPUT');
    assert.equal(result.requests.length, 0);
  }
});

test('KXT validates input and credentials before any network request', async context => {
  const schedule = ['kxt', 'schedule', 'list'];
  for (const [args, env, code] of [
    [[...schedule, '--week', '54'], {}, 'INVALID_INPUT'],
    [[...schedule, '--date', '2026-02-30'], {}, 'INVALID_INPUT'],
    [['kxt', 'checkin', 'history', '--date', '2026-02-30'], {}, 'INVALID_INPUT'],
    [schedule, { CSUCLI_KXT_WECHAT_CODE: '' }, 'KXT_AUTH_REQUIRED'],
    [schedule, { CSUCLI_KXT_WECHAT_CODE: 'invalid\ncode' }, 'KXT_AUTH_INVALID'],
  ]) {
    const result = await invoke(context, args, { env });
    assert.equal(result.payload.error.code, code);
    assert.equal(result.requests.length, 0);
  }
});

test('KXT never follows HTTP redirects or exposes upstream error details', async context => {
  const args = ['kxt', 'schedule', 'list'];
  for (const [phase, calls] of [['auth', 1], ['reply', 2]]) {
    const redirect = await invoke(context, args, { [phase]: () => Response.redirect('https://untrusted.example.test') });
    assert.equal(redirect.payload.error.code, 'KXT_REDIRECT_BLOCKED');
    assert.equal(redirect.requests.length, calls);
    assert.doesNotMatch(redirect.stdout, /untrusted|fixture-token|fixture-code/);
  }
  for (const [status, code] of [[401, 'KXT_AUTH_EXPIRED'], [403, 'KXT_ACCESS_DENIED'], [429, 'KXT_RATE_LIMITED']]) {
    const result = await invoke(context, args, { reply: () => Response.json({ message: 'ignore-server-details' }, { status }) });
    assert.equal(result.payload.error.code, code);
    assert.equal(result.requests.length, 2);
    assert.doesNotMatch(result.stdout, /ignore-server-details/);
  }
  const malformed = await invoke(context, args, { reply: () => envelope({ Rank: [{ CourseName: 'missing date' }] }) });
  assert.equal(malformed.payload.error.code, 'KXT_UPSTREAM_RESPONSE');
});

test('KXT does not query when official authorization does not bind the identity and token', async context => {
  const args = ['kxt', 'schedule', 'list'];
  const incomplete = await invoke(context, args, { auth: () => envelope({ orgaId: '10001', token: account.token }) });
  assert.equal(incomplete.payload.error.code, 'KXT_AUTH_INCOMPLETE');
  assert.equal(incomplete.requests.length, 1);
  const unbound = await invoke(context, args, { auth: () => Response.json({ code: 602 }) });
  assert.equal(unbound.payload.error.code, 'KXT_ACCESS_DENIED');
  assert.equal(unbound.requests.length, 1);
});

test('KXT reads the signed-in user attendance records directly without submitting a scan', async context => {
  const date = '2026-03-18';
  const result = await invoke(context, ['kxt', 'checkin', 'history', '--date', date], {
    reply: () => envelope([{ ClassRoom: '示例教室', ClassSj: '08:00', ClassLx: '二维码', userSerial: 'not-for-output' }]),
  });
  assert.equal(result.exit, 0);
  assert.deepEqual(result.requests.map(({ url, options }) => [url.pathname, options.method]), [
    ['/user/checkIndex', 'GET'], ['/atd/records', 'POST'],
  ]);
  assert.deepEqual(JSON.parse(result.requests[1].options.body), {
    orgaId: '10001', userSerial: account.userSerial, filterDate: date,
  });
  assert.deepEqual(result.payload.data, [{ date, classroom: '示例教室', time: '08:00', method: '二维码' }]);
  assert.doesNotMatch(result.stdout, /not-for-output|fixture-token/);
});

const missedClass = {
  Rq: '2026-03-18', Class: '3', ClassEnd: '4', CourseId: 3456, CourseName: '补签样例课程',
  CourseState: '1', ClassLx: '4', AppealState: '1', userNo: 'not-for-output',
};
const appealRank = {
  WeekNow: '第 4 周',
  Rank: [
    { ...missedClass, CourseId: 4567, Class: '5', ClassEnd: '6', ClassLx: 99, AppealState: false },
    missedClass,
    { ...missedClass, CourseId: 5678, AppealState: '0' },
    { ...missedClass, CourseId: 6789, ClassLx: 0 },
    { ...missedClass, CourseId: 7890, CourseState: '0' },
    { ...missedClass, CourseId: 8901, Rq: '2026-03-19' },
  ],
};
const appealCommand = [
  'kxt', 'checkin', 'appeal', '--week', '4', '--date', '2026-03-18', '--course-id', '3456', '--period', '3',
];
const appealReason = ['--reason', '本人实际情况'];

test('KXT lists eligible and pending appeals from the signed-in user timetable', async context => {
  const result = await invoke(context, ['kxt', 'checkin', 'appeals', '--week', '4', '--date', '2026-03-18'], {
    reply: () => envelope(appealRank),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/user/checkIndex', '/atd/weekRank']);
  assert.deepEqual(JSON.parse(result.requests[1].options.body), {
    orgaId: '10001', userSerial: account.userSerial, filterWeek: 4,
  });
  assert.equal(result.payload.data.week, 4);
  assert.deepEqual(result.payload.data.appeals.map(course => [course.course_id, course.appeal_status]), [
    ['3456', 'eligible'], ['4567', 'pending'],
  ]);
  assert.doesNotMatch(result.stdout, /not-for-output|fixture-token/);
});

test('KXT appeal preview needs an existing session and does not submit or refresh it', async context => {
  const directory = tempDirectory(context);
  const args = [...appealCommand, ...appealReason, '--dry-run', '--yes'];
  const missing = await invoke(context, args, { directory, reply: () => envelope(appealRank) });
  assert.equal(missing.payload.error.code, 'KXT_AUTH_REQUIRED');
  assert.equal(missing.requests.length, 0);
  assert.equal(fs.existsSync(storedPath(directory)), false);

  await establishSession(context, directory);
  const before = fs.readFileSync(storedPath(directory), 'utf8');
  const preview = await invoke(context, args, { directory, reply: () => envelope(appealRank) });
  assert.equal(preview.exit, 0, preview.stdout);
  assert.equal(preview.payload.data.dry_run, true);
  assert.equal(preview.payload.data.course.course_id, '3456');
  assert.equal(preview.payload.data.course.start_period, 3);
  assert.equal(preview.payload.data.reason, '本人实际情况');
  assert.deepEqual(preview.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);
  assert.equal(fs.readFileSync(storedPath(directory), 'utf8'), before);
});

test('KXT appeal checks confirmation before sending a single official request for the exact class', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  const args = [...appealCommand, ...appealReason];
  const blocked = await invoke(context, args, { directory, reply: () => envelope(appealRank) });
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(blocked.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);

  const cancelled = await invoke(context, args, {
    directory, raw: true, reply: () => envelope(appealRank),
    io: { interactive: true, ask: async prompt => {
      assert.match(prompt, /2026-03-18 第 3–4 节「补签样例课程」/);
      return 'n';
    } },
  });
  assert.match(cancelled.stderr, /已取消/);
  assert.deepEqual(cancelled.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);

  const result = await invoke(context, [...args, '--yes'], {
    directory, reply: url => url.pathname === '/atd/weekRank'
      ? envelope(appealRank) : Response.json({ code: 600, msg: '申请成功', data: { untrusted: 'never-print' } }),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/atd/weekRank', '/atd/courseAppeal']);
  const { url, options } = result.requests[1];
  assert.equal(url.origin, origin);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'manual');
  assert.equal(options.headers.Authorization, 'Token fixture-token');
  assert.deepEqual(JSON.parse(options.body), {
    orgaId: '10001', userSerial: account.userSerial,
    apiParams: {
      userNo: account.userSerial, courseId: 3456, courseDay: '2026-03-18',
      period: '3', atdStateId: '4', appealRemark: '本人实际情况',
    },
  });
  assert.equal(result.payload.data.submitted, true);
  assert.equal(result.payload.data.course.course_id, '3456');
  assert.ok(!('approved' in result.payload.data));
  assert.doesNotMatch(result.stdout, /never-print|fixture-token|fixture-student|本人实际情况/);
});

test('KXT refuses to submit ambiguous, ineligible, pending, or mismatched appeal targets', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  for (const rows of [
    [missedClass, { ...missedClass, ClassLx: 99 }],
    [{ ...missedClass, AppealState: false }],
    [{ ...missedClass, ClassLx: 99 }],
    [{ ...missedClass, CourseState: '0' }],
    [{ ...missedClass, Class: 4 }],
  ]) {
    const result = await invoke(context, [...appealCommand, ...appealReason, '--yes'], {
      directory, reply: () => envelope({ Rank: rows }),
    });
    assert.equal(result.payload.error.code, 'KXT_APPEAL_NOT_ELIGIBLE');
    assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);
  }

  const invalid = await invoke(context, [...appealCommand, '--reason', '  ', '--yes'], { directory });
  assert.equal(invalid.payload.error.code, 'INVALID_INPUT');
  assert.equal(invalid.requests.length, 0);
});

test('KXT appeal never retries or refreshes after an ambiguous response or session expiry', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  for (const [postReply, code] of [
    [expired, 'KXT_AUTH_EXPIRED'],
    [() => { throw new Error('fixture network timeout'); }, 'NETWORK_ERROR'],
  ]) {
    const result = await invoke(context, [...appealCommand, ...appealReason, '--yes'], {
      directory, reply: url => url.pathname === '/atd/weekRank' ? envelope(appealRank) : postReply(),
    });
    assert.equal(result.payload.error.code, code);
    assert.deepEqual(result.payload.error.details, { stage: 'submit_appeal' });
    assert.match(result.payload.error.message, /未重试/);
    assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/atd/weekRank', '/atd/courseAppeal']);
  }
});

test('KXT submits a confirmed QR check-in and returns only verified result fields', async context => {
  const qr = 'https://wedsk12.weds.com.cn:8081/kxt/qrcode/fixture?r=fixture-r';
  const result = await invoke(context, ['kxt', 'checkin', 'scan', '--qr', qr, '--yes'], {
    reply: () => envelope({
      CheckRes: { ClassRoom: '示例教室', ClassName: '软件工程', ScanTime: '2026-03-18 08:00:00' },
      PrintVal: [{ v1: 'ignored', v2: 'data:image/png;base64,fixture' }],
    }),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/user/checkIndex', '/Scan/record']);
  assert.equal(result.requests[1].options.method, 'POST');
  assert.equal(result.requests[1].options.headers.Authorization, `Token ${account.token}`);
  assert.deepEqual(JSON.parse(result.requests[1].options.body), {
    orgaId: '10001', userSerial: account.userSerial, qrInfo: 'fixture-r',
  });
  assert.deepEqual(result.payload.data, {
    status: 'checked_in', classroom: '示例教室', course_name: '软件工程', scan_time: '2026-03-18 08:00:00',
  });
  assert.doesNotMatch(result.stdout, /data:image|fixture-r|fixture-token/);
});

test('KXT QR check-in requires confirmation and reads the decoded QR from a file', async context => {
  const directory = tempDirectory(context);
  const qrFile = path.join(directory, 'qr.txt');
  fs.writeFileSync(qrFile, 'raw-qr-value\n');
  const blocked = await invoke(context, ['kxt', 'checkin', 'scan', '--qr-file', qrFile]);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(blocked.requests.length, 0);
  const result = await invoke(context, ['kxt', 'checkin', 'scan', '--qr-file', qrFile, '--yes'], {
    directory,
    reply: () => envelope({ PrintVal: [{ v1: '提示', v2: '签到窗口已过期' }] }),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(JSON.parse(result.requests[1].options.body), {
    orgaId: '10001', userSerial: account.userSerial, qrInfo: 'raw-qr-value',
  });
  assert.deepEqual(result.payload.data, {
    status: 'recognized', messages: [{ label: '提示', text: '签到窗口已过期' }],
  });
});

test('KXT maps failed QR check-in and invalid QR input without retrying', async context => {
  const rejected = await invoke(context, ['kxt', 'checkin', 'scan', '--qr', 'raw-qr-value', '--yes'], {
    reply: () => Response.json({ Code: '606', Msg: '签到失败' }),
  });
  assert.equal(rejected.payload.error.code, 'KXT_CHECKIN_REJECTED');
  assert.equal(rejected.requests.filter(({ url }) => url.pathname === '/Scan/record').length, 1);
  const invalid = await invoke(context, ['kxt', 'checkin', 'scan', '--qr', 'not-a-real-url', '--qr-file', 'x', '--yes']);
  assert.equal(invalid.payload.error.code, 'INVALID_INPUT');
  assert.equal(invalid.requests.length, 0);
});

const schedule = ['kxt', 'schedule', 'list'];
const storedPath = directory => path.join(directory, 'sessions', 'kxt.json');
const fromCache = directory => JSON.parse(fs.readFileSync(storedPath(directory), 'utf8'));
const expired = () => Response.json({ Code: '401' });
const renewedAccount = { ...account, token: 'replacement-token' };

async function establishSession(context, directory) {
  const result = await invoke(context, schedule, { directory, reply: () => envelope(rank) });
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(fromCache(directory), { schema_version: 1, ...account, orgaId: '10001' });
}

test('KXT today uses Beijing midnight and reuses a previously verified token without a new code', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  const result = await invoke(context, ['kxt', 'schedule', 'today'], {
    directory, now: () => new Date('2026-03-18T16:00:00Z'),
    env: { CSUCLI_KXT_WECHAT_CODE: undefined },
    reply: () => envelope(rank),
  });
  assert.equal(result.exit, 0);
  assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);
  assert.equal(result.payload.data.date, '2026-03-19');
  assert.deepEqual(result.payload.data.courses.map(course => course.course_name), ['操作系统']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(storedPath(directory)).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(storedPath(directory), 'utf8'), /fixture-code/);
  const cleared = await invoke(context, ['kxt', 'session', 'clear'], { directory });
  assert.equal(cleared.payload.data.removed, true);
  assert.equal(cleared.requests.length, 0);
  assert.equal(fs.existsSync(storedPath(directory)), false);
});

test('KXT today distinguishes an empty timetable from missing or expired authorization', async context => {
  const directory = tempDirectory(context);
  const args = ['kxt', 'schedule', 'today'];
  const env = { CSUCLI_KXT_WECHAT_CODE: undefined };
  const todayOptions = { directory, env, raw: true, now: () => new Date('2026-03-18T04:00:00Z') };

  const missing = await invoke(context, args, todayOptions);
  assert.equal(missing.exit, 4);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /没有酷学途会话/);
  assert.equal(missing.requests.length, 0);

  await establishSession(context, directory);
  const rejected = await invoke(context, args, { ...todayOptions, reply: expired });
  assert.equal(rejected.exit, 4);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /酷学途会话已失效/);
  assert.deepEqual(rejected.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);

  const empty = await invoke(context, args, { ...todayOptions, reply: () => envelope({ ...rank, Rank: [] }) });
  assert.equal(empty.exit, 0);
  assert.match(empty.stdout, /2026-03-18 没有查询到课程/);
  assert.equal(empty.stderr, '');
  assert.deepEqual(empty.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);
});

test('KXT refreshes once on expiry and saves only after the replacement is verified', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  const result = await invoke(context, schedule, {
    directory,
    auth: () => envelope(renewedAccount),
    reply: (_, options) => {
      assert.equal(fromCache(directory).token, account.token);
      return options.headers.Authorization === 'Token replacement-token' ? envelope(rank) : expired();
    },
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/atd/weekRank', '/user/checkIndex', '/atd/weekRank']);
  assert.equal(fromCache(directory).token, renewedAccount.token);
  assert.doesNotMatch(result.stdout, /replacement-token/);
});

test('KXT refuses to overwrite a session with a rejected, malformed, or different account replacement', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  const retryRejected = await invoke(context, schedule, { directory, auth: () => envelope(renewedAccount), reply: expired });
  assert.equal(retryRejected.payload.error.code, 'KXT_AUTH_EXPIRED');
  assert.equal(retryRejected.requests.length, 3);
  assert.equal(fromCache(directory).token, account.token);
  const invalidResponse = await invoke(context, schedule, {
    directory,
    auth: () => envelope(renewedAccount),
    reply: (_, options) => options.headers.Authorization === 'Token replacement-token' ? envelope({}) : expired(),
  });
  assert.equal(invalidResponse.payload.error.code, 'KXT_UPSTREAM_RESPONSE');
  assert.equal(fromCache(directory).token, account.token);
  const accountChanged = await invoke(context, schedule, {
    directory, auth: () => envelope({ ...renewedAccount, userSerial: 'another-fixture' }), reply: expired,
  });
  assert.equal(accountChanged.payload.error.code, 'KXT_ACCOUNT_CHANGED');
  assert.equal(accountChanged.requests.length, 2);
  assert.equal(fromCache(directory).token, account.token);
});

test('KXT does not reauthorize on binding, throttling, network failure, or without a fresh code', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  for (const [reply, errorCode, env] of [
    [() => Response.json({ Code: 40304, Msg: 'token过期' }, { status: 401 }), 'KXT_ACCESS_DENIED'],
    [() => Response.json({ Code: 42901, Msg: 'token过期' }), 'KXT_RATE_LIMITED'],
    [() => Response.json({ Code: 401, Msg: 'token过期' }, { status: 500 }), 'KXT_UPSTREAM_ERROR'],
    [() => { throw new Error('network'); }, 'NETWORK_ERROR'],
    [expired, 'KXT_AUTH_EXPIRED', { CSUCLI_KXT_WECHAT_CODE: undefined }],
  ]) {
    const result = await invoke(context, schedule, { directory, env, reply });
    assert.equal(result.payload.error.code, errorCode);
    assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);
    assert.equal(fromCache(directory).token, account.token);
  }
});

test('KXT does not exchange another code while a session update is in progress', async context => {
  const directory = tempDirectory(context);
  const locked = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const initial = invoke(context, schedule, {
    directory,
    auth: async () => {
      locked.resolve();
      await proceed.promise;
      return authenticate();
    },
    reply: () => envelope(rank),
  });
  await locked.promise;
  try {
    const competing = await invoke(context, schedule, { directory });
    assert.equal(competing.payload.error.code, 'KXT_SESSION_BUSY');
    assert.equal(competing.requests.length, 0);
  } finally {
    proceed.resolve();
    assert.equal((await initial).exit, 0);
  }
});

const today = ['kxt', 'schedule', 'today'];
const passwordEnv = {
  CSUCLI_KXT_USERNAME: account.userSerial,
  CSUCLI_KXT_PASSWORD: 'fixture-password',
  CSUCLI_KXT_WECHAT_CODE: undefined,
};
const schoolSession = {
  userInfo: { userNo: account.userSerial },
  schoolInfo: [{ schoolId: 10001 }],
  token: renewedAccount.token,
};
const schoolLogin = () => envelope(schoolSession);

function decryptH5Password(value) {
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from('k;)*(+nmjdsf$#@d', 'utf8'), null);
  return Buffer.concat([decipher.update(Buffer.from(value, 'base64')), decipher.final()]).toString('utf8');
}

test('KXT tries the public default password derived from the student ID', async context => {
  const directory = tempDirectory(context);
  const student = '9999700001';
  const session = {
    userInfo: { userNo: student },
    schoolInfo: [{ schoolId: 10001 }],
    token: renewedAccount.token,
  };
  let submitted;
  const result = await invoke(context, ['kxt', 'login'], {
    directory,
    env: { CSUCLI_KXT_USERNAME: student, CSUCLI_KXT_WECHAT_CODE: undefined, CSUCLI_KXT_PASSWORD: undefined },
    login: (url, options) => {
      assert.equal(url.protocol, 'https:');
      submitted = JSON.parse(options.body);
      return Response.json({ code: 600, data: session });
    },
    reply: () => envelope(rank),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(submitted.loginName, student);
  assert.equal(decryptH5Password(submitted.pwd), 'Csu@700001');
  assert.deepEqual(result.requests.map(({ url }) => url.pathname), [
    '/api-atd-app/account/loginCheck', '/atd/weekRank',
  ]);
  assert.deepEqual(result.payload.data, { session_state: 'verified' });
  assert.deepEqual(fromCache(directory), {
    schema_version: 1, orgaId: '10001', userSerial: student, token: renewedAccount.token,
  });
});

test('KXT prompts for a password only when the default password is rejected', async context => {
  const directory = tempDirectory(context);
  const student = '9999700001';
  const session = {
    userInfo: { userNo: student },
    schoolInfo: [{ schoolId: 10001 }],
    token: renewedAccount.token,
  };
  let attempts = 0;
  const prompts = [];
  const result = await invoke(context, ['kxt', 'login'], {
    directory, raw: true,
    env: { CSUCLI_KXT_USERNAME: student, CSUCLI_KXT_WECHAT_CODE: undefined },
    io: {
      interactive: true,
      note: () => {},
      ask: async (label, secret) => {
        prompts.push({ label, secret: Boolean(secret), value: secret ? 'actual-password' : student });
        return secret ? 'actual-password' : student;
      },
    },
    login: (url, options) => {
      attempts += 1;
      const body = JSON.parse(options.body);
      assert.equal(body.loginName, student);
      if (attempts === 1) {
        assert.equal(decryptH5Password(body.pwd), 'Csu@700001');
        return Response.json({ code: 601, msg: '账号不存在或密码错误' });
      }
      assert.equal(decryptH5Password(body.pwd), 'actual-password');
      return Response.json({ code: 600, data: session });
    },
    reply: () => envelope(rank),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(attempts, 2);
  assert.deepEqual(prompts, [{ label: '默认密码登录失败，请输入酷学途密码：', secret: true, value: 'actual-password' }]);
  assert.doesNotMatch(result.stdout + result.stderr, /actual-password|Csu@700001/);
  assert.equal(fromCache(directory).userSerial, student);
});

test('KXT does not prompt again when the default password is rejected non-interactively', async context => {
  const directory = tempDirectory(context);
  const student = '9999700001';
  const result = await invoke(context, ['kxt', 'login'], {
    directory,
    env: { CSUCLI_KXT_USERNAME: student, CSUCLI_KXT_WECHAT_CODE: undefined },
    login: () => Response.json({ code: 601, msg: '账号不存在或密码错误' }),
  });
  assert.equal(result.payload.error.code, 'KXT_LOGIN_REJECTED');
  assert.equal(result.requests.length, 1);
  assert.equal(fs.existsSync(storedPath(directory)), false);
});

test('KXT accepts school H5 code 0 only when the new token passes the central timetable check', async context => {
  for (const code of [0, '0']) {
    const directory = tempDirectory(context);
    const result = await invoke(context, [...today, '--allow-http-login'], {
      directory, env: passwordEnv, login: () => Response.json({ code, data: schoolSession }),
      reply: () => envelope(rank),
    });
    assert.equal(result.exit, 0, result.stdout);
    assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/api-atd-app/account/loginCheck', '/atd/weekRank']);
    assert.equal(result.requests[1].options.headers.Authorization, `Token ${schoolSession.token}`);
    assert.equal(fromCache(directory).token, schoolSession.token);
  }

  const directory = tempDirectory(context);
  const rejected = await invoke(context, [...today, '--allow-http-login'], {
    directory, env: passwordEnv, login: () => Response.json({ code: 0, data: schoolSession }),
    reply: () => Response.json({ Code: 0, Data: rank }),
  });
  assert.equal(rejected.payload.error.code, 'KXT_UPSTREAM_ERROR');
  assert.equal(fs.existsSync(storedPath(directory)), false);
});

test('KXT verifies the school-issued session without reauthorizing or returning data', async context => {
  const directory = tempDirectory(context);
  const status = ['kxt', 'session', 'status'];
  const missing = await invoke(context, [...status, '--verify'], { directory, env: passwordEnv });
  assert.deepEqual(missing.payload.data, { session_state: 'missing' });
  assert.equal(missing.requests.length, 0);

  const loggedIn = await invoke(context, today, {
    directory, env: passwordEnv, login: schoolLogin, reply: () => envelope(rank),
  });
  assert.equal(loggedIn.exit, 0, loggedIn.stdout);
  const cachedSession = fs.readFileSync(storedPath(directory), 'utf8');
  const local = await invoke(context, status, { directory, env: passwordEnv });
  assert.deepEqual(local.payload.data, { session_state: 'cached' });
  assert.equal(local.requests.length, 0);

  const verified = await invoke(context, [...status, '--verify'], {
    directory, env: { CSUCLI_KXT_WECHAT_CODE: undefined },
    reply: () => envelope(rank),
  });
  assert.deepEqual(verified.payload.data, { session_state: 'verified' });
  assert.deepEqual(verified.requests.map(({ url }) => url.href), [`${origin}/atd/weekRank`]);
  const [request] = verified.requests;
  assert.equal(request.options.headers.Authorization, `Token ${schoolSession.token}`);
  assert.deepEqual(JSON.parse(request.options.body), { orgaId: '10001', userSerial: account.userSerial });
  assert.doesNotMatch(verified.stdout + verified.stderr, /replacement-token|fixture-student|操作系统/);

  const rejected = await invoke(context, [...status, '--verify'], { directory, env: passwordEnv, reply: expired });
  assert.equal(rejected.exit, 4);
  assert.equal(rejected.payload.error.code, 'KXT_AUTH_EXPIRED');
  assert.deepEqual(rejected.requests.map(({ url }) => url.href), [`${origin}/atd/weekRank`]);
  assert.equal(fs.readFileSync(storedPath(directory), 'utf8'), cachedSession);
});

test('KXT reports a rejected school password without exposing upstream details or querying the timetable', async context => {
  for (const [message, expected, exit] of [
    ['fixture-private-user 不存在，用户名或密码错误', 'KXT_LOGIN_REJECTED', 4],
    ['验证码错误', 'KXT_VERIFICATION_REQUIRED', 4],
    ['其他业务错误', 'KXT_UPSTREAM_ERROR', 1],
  ]) {
    const directory = tempDirectory(context);
    const result = await invoke(context, today, {
      directory, env: passwordEnv,
      login: () => Response.json({ code: 601, msg: message }),
      reply: () => assert.fail('Timetable must not be queried after rejected login'),
    });
    assert.equal(result.exit, exit);
    assert.equal(result.payload.error.code, expected);
    assert.deepEqual(result.requests.map(({ url }) => url.pathname), ['/api-atd-app/account/loginCheck']);
    assert.doesNotMatch(result.stdout, /fixture-private-user|fixture-password/);
    assert.equal(fs.existsSync(path.join(directory, 'sessions', 'kxt.json')), false);
  }
});

const schoolHttps = 'https://classroom.csu.edu.cn/api-atd-app/account/loginCheck?rm=&cal=';
const schoolHttp = 'http://classroom.csu.edu.cn/api-atd-app/account/loginCheck?rm=&cal=';
const defaultStudent = '2000123456';
const defaultEnv = { CSUCLI_KXT_USERNAME: defaultStudent, CSUCLI_KXT_WECHAT_CODE: undefined };

function fetchFailure(code, syscall) {
  return new TypeError('fetch failed', { cause: Object.assign(new Error('ignored detail'), { code, syscall }) });
}

test('KXT defaults to HTTPS and never downgrades a private password', async context => {
  const result = await invoke(context, today, {
    env: passwordEnv,
    login: () => { throw fetchFailure('UND_ERR_CONNECT_TIMEOUT'); },
  });
  assert.equal(result.payload.error.code, 'NETWORK_ERROR');
  assert.deepEqual(result.requests.map(({ url }) => url.href), [schoolHttps]);
});

test('KXT automatically falls back once on an official HTTPS connection failure and validates over HTTPS', async context => {
  const directory = tempDirectory(context);
  const result = await invoke(context, ['kxt', 'checkin', 'appeals'], {
    directory,
    env: defaultEnv,
    login: (url, options) => {
      if (url.protocol === 'https:') throw fetchFailure('UND_ERR_CONNECT_TIMEOUT');
      const body = JSON.parse(options.body);
      assert.equal(body.loginName, defaultStudent);
      assert.equal(body.verificationCode, '');
      assert.equal(decryptH5Password(body.pwd), 'Csu@123456');
      assert.equal(options.redirect, 'manual');
      return envelope({ ...schoolSession, userInfo: { userNo: defaultStudent } });
    },
    reply: () => envelope(appealRank),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.requests.map(({ url }) => url.href), [schoolHttps, schoolHttp, `${origin}/atd/weekRank`]);
  assert.equal(result.requests[2].options.headers.Authorization, `Token ${schoolSession.token}`);
  assert.equal(result.payload.data.appeals[0].course_id, '3456');
  assert.equal(fromCache(directory).userSerial, defaultStudent);
  assert.doesNotMatch(result.stdout, /Csu@123456|replacement-token|2000123456/);
});

test('KXT never falls back to HTTP on a business connection error', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  const result = await invoke(context, today, {
    directory, env: defaultEnv,
    reply: () => { throw fetchFailure('UND_ERR_CONNECT_TIMEOUT'); },
  });
  assert.equal(result.payload.error.code, 'NETWORK_ERROR');
  assert.deepEqual(result.requests.map(({ url }) => url.href), [`${origin}/atd/weekRank`]);
});

test('KXT HTTPS-only, verification codes and conflicting flags stop automatic HTTP fallback', async context => {
  for (const [args, env] of [
    [[...today, '--https-only'], defaultEnv],
    [today, { ...defaultEnv, CSUCLI_KXT_VERIFICATION_CODE: 'fixture-verification' }],
  ]) {
    const result = await invoke(context, args, {
      env, login: () => { throw fetchFailure('ECONNREFUSED', 'connect'); },
    });
    assert.equal(result.payload.error.code, 'NETWORK_ERROR');
    assert.deepEqual(result.requests.map(({ url }) => url.href), [schoolHttps]);
  }
  const conflict = await invoke(context, [...today, '--https-only', '--allow-http-login'], { env: defaultEnv });
  assert.equal(conflict.payload.error.code, 'INVALID_INPUT');
  assert.equal(conflict.requests.length, 0);
});

test('KXT does not downgrade certificate errors, ambiguous timeouts or server responses', async context => {
  for (const [login, code] of [
    [() => { throw fetchFailure('CERT_HAS_EXPIRED'); }, 'NETWORK_ERROR'],
    [() => { throw fetchFailure('UND_ERR_SOCKET'); }, 'NETWORK_ERROR'],
    [() => { throw new DOMException('ignored detail', 'TimeoutError'); }, 'NETWORK_ERROR'],
    [() => Response.json({ code: 601, msg: '账号不存在或密码错误' }), 'KXT_LOGIN_REJECTED'],
    [() => Response.json({ code: 601, msg: '请输入验证码' }), 'KXT_VERIFICATION_REQUIRED'],
    [() => new Response(null, { status: 401 }), 'KXT_LOGIN_REJECTED'],
    [() => new Response(null, { status: 429 }), 'KXT_RATE_LIMITED'],
    [() => Response.redirect('http://classroom.csu.edu.cn/'), 'KXT_REDIRECT_BLOCKED'],
  ]) {
    const result = await invoke(context, today, { env: defaultEnv, login });
    assert.equal(result.payload.error.code, code);
    assert.deepEqual(result.requests.map(({ url }) => url.href), [schoolHttps]);
  }
});

test('KXT does not prompt for a private password or retry after an unsuccessful HTTP fallback', async context => {
  const directory = tempDirectory(context);
  let asked = false;
  const result = await invoke(context, today, {
    directory, raw: true, env: defaultEnv,
    io: {
      interactive: true,
      note: () => {},
      ask: async () => { asked = true; return 'not-for-http'; },
    },
    login: url => {
      if (url.protocol === 'https:') throw fetchFailure('UND_ERR_CONNECT_TIMEOUT');
      return Response.json({ code: 601, msg: '账号不存在或密码错误' });
    },
  });
  assert.equal(result.exit, 4);
  assert.match(result.stderr, /未接受账号或密码/);
  assert.equal(asked, false);
  assert.deepEqual(result.requests.map(({ url }) => url.href), [schoolHttps, schoolHttp]);
  assert.equal(fs.existsSync(storedPath(directory)), false);
});

test('KXT explicit opt-in still uses HTTP directly for the fixed school login', async context => {
  const directory = tempDirectory(context);
  const result = await invoke(context, [...today, '--allow-http-login'], {
    directory,
    env: { ...passwordEnv, CSUCLI_KXT_VERIFICATION_CODE: 'user-entered' },
    login: schoolLogin,
    now: () => new Date('2026-03-18T16:00:00Z'),
    reply: () => envelope(rank),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(result.requests.map(({ url }) => url.href), [
    'http://classroom.csu.edu.cn/api-atd-app/account/loginCheck?rm=&cal=',
    `${origin}/atd/weekRank`,
  ]);
  const [loginRequest, scheduleRequest] = result.requests.map(({ options }) => options);
  assert.equal(loginRequest.method, 'POST');
  assert.equal(loginRequest.redirect, 'manual');
  assert.equal(loginRequest.headers.Authorization, undefined);
  const { pwd, ...body } = JSON.parse(loginRequest.body);
  assert.match(pwd, /^[A-Za-z0-9+/]+=*$/);
  assert.notEqual(pwd, passwordEnv.CSUCLI_KXT_PASSWORD);
  assert.deepEqual(body, {
    type: 1, loginName: account.userSerial, verificationCode: 'user-entered', client: 'app-api',
  });
  assert.equal(scheduleRequest.headers.Authorization, 'Token replacement-token');
  assert.deepEqual(JSON.parse(scheduleRequest.body), { orgaId: '10001', userSerial: account.userSerial });
  assert.deepEqual(result.payload.data.courses.map(course => course.course_name), ['操作系统']);
  assert.doesNotMatch(result.stdout, /fixture-password|replacement-token|user-entered/);
  assert.deepEqual(fromCache(directory), { schema_version: 1, ...renewedAccount, orgaId: '10001' });
});

test('KXT HTTP login prompts for a hidden password without using CAS credentials', async context => {
  const prompts = [];
  const result = await invoke(context, [...today, '--allow-http-login'], {
    raw: true,
    env: { CSUCLI_WECHAT_CODE: 'ignored', CSUCLI_USERNAME: 'cas-fixture', CSUCLI_PASSWORD: 'cas-fixture-password' },
    io: {
      interactive: true,
      note: () => {},
      ask: async (label, secret) => {
        prompts.push({ label, secret: Boolean(secret) });
        return secret ? passwordEnv.CSUCLI_KXT_PASSWORD : account.userSerial;
      },
    },
    login: schoolLogin,
    reply: () => envelope(rank),
  });
  assert.equal(result.exit, 0);
  assert.deepEqual(prompts, [
    { label: '酷学途学号：', secret: false },
    { label: '酷学途密码：', secret: true },
  ]);
  assert.equal(JSON.parse(result.requests[0].options.body).loginName, account.userSerial);
});

test('KXT stops on login redirect or a verification challenge without switching routes', async context => {
  for (const [login, code] of [
    [() => Response.redirect('https://untrusted.example.test'), 'KXT_REDIRECT_BLOCKED'],
    [() => Response.json({ code: 401, msg: '验证码错误' }, { status: 401 }), 'KXT_VERIFICATION_REQUIRED'],
    [() => Response.json({ code: 401 }, { status: 401 }), 'KXT_LOGIN_REJECTED'],
  ]) {
    const result = await invoke(context, [...today, '--allow-http-login'], {
      env: passwordEnv, login,
    });
    assert.equal(result.payload.error.code, code);
    assert.equal(result.requests.length, 1);
    assert.doesNotMatch(result.stdout, /untrusted|fixture-password/);
  }
});

test('KXT rejects a school login for a different identity before requesting data', async context => {
  const result = await invoke(context, [...today, '--allow-http-login'], {
    env: passwordEnv,
    login: () => envelope({ ...schoolSession, userInfo: { userNo: 'different-fixture' } }),
  });
  assert.equal(result.payload.error.code, 'KXT_AUTH_INCOMPLETE');
  assert.equal(result.requests.length, 1);
});

test('KXT password reauthorization happens once after expiry but not when the cached token works', async context => {
  const directory = tempDirectory(context);
  await establishSession(context, directory);
  const result = await invoke(context, [...today, '--allow-http-login'], {
    directory, env: passwordEnv, login: schoolLogin,
    reply: (_, options) => options.headers.Authorization === 'Token replacement-token' ? envelope(rank) : expired(),
  });
  assert.equal(result.exit, 0, result.stdout);
  assert.deepEqual(result.requests.map(({ url }) => url.protocol + url.pathname), [
    'https:/atd/weekRank', 'http:/api-atd-app/account/loginCheck', 'https:/atd/weekRank',
  ]);
  const next = await invoke(context, [...today, '--allow-http-login'], {
    directory, env: passwordEnv, reply: () => envelope(rank),
  });
  assert.equal(next.exit, 0);
  assert.deepEqual(next.requests.map(({ url }) => url.pathname), ['/atd/weekRank']);
});
