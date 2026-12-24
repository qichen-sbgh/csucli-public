'use strict';

const assert = require('node:assert/strict');
const { createDecipheriv } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');
const { LIBZW_BASE, OPAC_BASE, createState } = require('../src/platforms/library/session');

const IDENTITY = 'https://ca.csu.edu.cn';
const BROKER = 'https://cas.csu.edu.cn';
const LIBZW_TOKEN = 'libzw-token-0123456789abcdef';
const OPAC_JWT = 'mock-opac-session-token-only';
const fakeSession = {
  schema_version: 1,
  libzw: { token: LIBZW_TOKEN },
  opac: {
    jwt: OPAC_JWT,
    jwt_header: 'jwtOpacAuth',
    group_code: '800388',
    cookies: [{ name: 'SESSION', value: 'opacsess', domain: 'opac.lib.csu.edu.cn', path: '/' }],
  },
};

function json(data) {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function response(body, { status = 200, headers = {} } = {}) {
  return new Response(body, { status, headers });
}

function redirect(location, { cookies = [] } = {}) {
  const headers = new Headers({ Location: location });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

function tempDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-library-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function harness(context, handler, { session = fakeSession, saved = null } = {}) {
  const directory = tempDirectory(context);
  if (session) createState(directory).saveSession(session);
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
      now: () => new Date('2026-12-23T04:00:00Z'),
    });
    return { exit, stdout, stderr, payload: stdout ? JSON.parse(stdout) : null };
  }
  return { invoke, requests, directory };
}

function aesKey() {
  const date = new Date();
  const pad = value => String(value).padStart(2, '0');
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  return day + day.split('').reverse().join('');
}

function decryptAes(body) {
  const decipher = createDecipheriv('aes-128-cbc', Buffer.from(aesKey(), 'utf8'), Buffer.from('ZZWBKJ_ZHIHUAWEI', 'utf8'));
  const text = Buffer.concat([decipher.update(body.aesjson, 'base64'), decipher.final()]).toString('utf8');
  return JSON.parse(text);
}

function casFormHtml() {
  return `<html><form id="pwdFromId" action="/authserver/login">
    <input name="username"><input name="password"><input name="captcha">
    <input id="pwdEncryptSalt" value="0011223344556677"><input name="execution" value="e1">
  </form></html>`;
}

test('library login follows CAS to libzw and opac and saves both sessions', async context => {
  const libzwLogin = `${LIBZW_BASE}/v4/login/cas`;
  const libzwCallback = `${LIBZW_BASE}/v4/login/cas?ticket=ST-1`;
  const opacService = `${OPAC_BASE}/csu_sso/login_auth/cas/csu/index`;
  let libzwSubmitted = false;
  const app = harness(context, async (url, options) => {
    // libzw CAS
    if (url.href === libzwLogin && options.method === 'GET') {
      if (libzwSubmitted) return redirect(`${LIBZW_BASE}/h5/index.html#/cas/?cas=castoken123`);
      return redirect(`${IDENTITY}/authserver/login?service=${encodeURIComponent(`${LIBZW_BASE}/v4/login/cas`)}`);
    }
    if (url.pathname === '/authserver/login' && options.method === 'POST') {
      assert.equal(options.body.get('username'), 'student');
      assert.ok(options.body.get('password'));
      // First POST belongs to libzw, second to opac
      const service = url.searchParams.get('service') || '';
      if (service.includes('libzw.csu.edu.cn')) {
        libzwSubmitted = true;
        return redirect(`${libzwCallback}`);
      }
      return redirect(`${OPAC_BASE}/csu_sso/login_auth/cas/csu/index?ticket=ST-2`);
    }
    if (url.pathname === '/authserver/login') return response(casFormHtml(), { headers: { 'Content-Type': 'text/html' } });
    if (url.pathname === '/authserver/checkNeedCaptcha.htl') {
      return response('{"isNeed":false}', { headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.href === libzwCallback) return redirect(libzwLogin);
    if (url.pathname === '/h5/index.html') return response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
    if (url.pathname === '/v4/login/user' && options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body), { cas: 'castoken123' });
      return json({ code: 0, message: '操作成功', data: { member: { token: LIBZW_TOKEN, id: '9999700001', name: '示例学生甲' } } });
    }
    if (url.pathname === '/v4/member/my') {
      assert.equal(options.headers.get('authorization'), `bearer${LIBZW_TOKEN}`);
      return json({ code: 0, message: '操作成功', data: { id: '9999700001', name: '示例学生甲', card: '990000001', roleName: '本科生', deptName: '计算机学院' } });
    }
    // opac CAS init + callback
    if (url.pathname === '/csu_sso/login_auth/init') {
      return response('<html></html>', {
        headers: {
          'Content-Type': 'text/html',
          'Set-Cookie': 'firstReferer=https%3A%2F%2Fopac.lib.csu.edu.cn%2Ffind%2Fsso%2Flogin%2Fcsu%2F0%3FpageType%3D6%26navigation%3D1; Path=/',
        },
      });
    }
    if (url.href === `${IDENTITY}/authserver/login?service=${encodeURIComponent(opacService)}`) {
      return response(casFormHtml(), { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/csu_sso/login_auth/cas/csu/index' && url.searchParams.has('ticket')) {
      return redirect(opacService);
    }
    if (url.href === opacService) {
      return response(`<html><script>
        var firstReferer = "https:\\/\\/opac.lib.csu.edu.cn\\/find\\/sso\\/login\\/csu\\/0?pageType=6\\u0026navigation=1";
        var url = "\\/csu_sso\\/login_auth\\/cas\\/csu\\/login";
        param["data"] = "abc123";
        param["time"] = 1796212345678;
        param["enc"] = "DEF456";
        param["displayName"] = "\\u793A\\u4F8B\\u5B66\\u751F\\u7532";
        param["userRole"] = 3;
        param["group1"] = null == null ? "" :null;
      </script></html>`, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.origin === 'https://unified-auth.chaoxing.com') {
      const refer = url.searchParams.get('refer');
      assert.ok(refer.startsWith('https://opac.lib.csu.edu.cn/find/sso/login/csu/0?pageType=6&navigation=1&data=abc123&time=1796212345678&enc=DEF456'));
      assert.equal(url.searchParams.get('displayName'), '示例学生甲');
      return response(`<html><script>window.location = '${OPAC_BASE}/find/sso/login/csu/0?pageType=6&navigation=1&data=abc123&time=1796212345678&enc=DEF456';</script></html>`, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/find/sso/login/csu/0') {
      return redirect(`${OPAC_BASE}/#/Home?jwt=${OPAC_JWT}&jwtHeader=jwtOpacAuth&pageType=6&navigation=1`, {
        cookies: ['SESSION=opacsess; Path=/'],
      });
    }
    if (url.origin === OPAC_BASE && url.pathname === '/') return response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
    if (url.pathname === '/oga/userinfo') {
      assert.equal(options.headers.get('jwtOpacAuth'), OPAC_JWT);
      return json({ success: true, message: '操作成功', errCode: 200, data: { name: '*学生甲', primaryId: '9999700001', status: '1' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  }, { session: null, saved: { username: 'student', password: 'raw-password' } });

  const result = await app.invoke(['--json', 'library', 'login']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.name, '示例学生甲');
  assert.equal(result.payload.data.student_id, '9999700001');
  const session = createState(app.directory).session();
  assert.equal(session.libzw.token, LIBZW_TOKEN);
  assert.equal(session.opac.jwt, OPAC_JWT);
  assert.equal(session.opac.jwt_header, 'jwtOpacAuth');
  assert.equal(session.opac.group_code, '800388');
  assert.deepEqual(session.opac.cookies.map(cookie => cookie.name).sort(), ['SESSION', 'firstReferer']);
});

test('library seats, reservations and violations parse libzw responses', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/v4/Space/map') {
      assert.deepEqual(JSON.parse(options.body), { id: '41' });
      return json({
        code: 0, message: '操作成功',
        data: {
          name: 'B区', name_merge: '潇湘校区馆-二楼-B区', type: '1', type_name: '普通座位',
          date: { reserveType: '1', list: [{ day: '2026-12-23', times: [{ id: '1704732', status: 1, start: '07:30', end: '22:00' }] }] },
        },
      });
    }
    if (url.pathname === '/v4/Space/seat') {
      const body = JSON.parse(options.body);
      assert.equal(body.id, '41');
      assert.equal(body.day, '2026-12-23');
      assert.equal(body.start_time, '07:30');
      assert.equal(body.end_time, '22:00');
      return json({
        code: 0, message: '操作成功',
        data: {
          total_num: 2, free_num: 1,
          list: [
            { id: '6519', no: 'XF2B001', area: '41', status: 1, status_name: '空闲' },
            { id: '6520', no: 'XF2B002', area: '41', status: 2, status_name: '使用中' },
          ],
        },
      });
    }
    if (url.pathname === '/v4/member/seat') {
      assert.deepEqual(JSON.parse(options.body), { type: '1', page: 1, limit: 10 });
      return json({
        code: 0, message: '操作成功',
        data: {
          total: '1', per_page: 10, current_page: 1, last_page: 1,
          data: [{
            id: '7507126', status: '4', status_name: '已结束', no: 'XF7A004', nameMerge: '潇湘校区馆-七楼-A区',
            beginTime: '2024-12-18 19:50:50', endTime: '2024-12-18 21:51:20', signInTime: '2024-12-18 20:07:45', oksign: '1',
          }],
        },
      });
    }
    if (url.pathname === '/v4/member/seatRenege') {
      return json({ code: 0, message: '操作成功', data: { total: '0', data: [] } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const seats = await app.invoke(['--json', 'library', 'seats', '--area', '41', '--date', '2026-12-23']);
  assert.equal(seats.exit, 0);
  assert.equal(seats.payload.data.free, 1);
  assert.equal(seats.payload.data.seats.length, 2);
  assert.deepEqual(seats.payload.data.seats[0], {
    id: '6519', no: 'XF2B001', area_id: '41', status: 1, status_name: '空闲', category: null,
  });

  const reservations = await app.invoke(['--json', 'library', 'reservations']);
  assert.equal(reservations.exit, 0);
  assert.deepEqual(reservations.payload.data.reservations[0], {
    id: '7507126', status: 4, status_name: '已结束', seat_no: 'XF7A004', area: '潇湘校区馆-七楼-A区',
    start_at: '2024-12-18 19:50:50', end_at: '2024-12-18 21:51:20',
    sign_in_at: '2024-12-18 20:07:45', sign_out_at: null, signed_in: true, type: null,
  });

  const violations = await app.invoke(['--json', 'library', 'violations']);
  assert.equal(violations.exit, 0);
  assert.equal(violations.payload.data.total, 0);
});

test('library reserve, cancel, signin, leave and checkout encrypt payloads and require confirmation', async context => {
  const posted = [];
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/v4/Space/map') {
      return json({
        code: 0, message: '操作成功',
        data: {
          name: 'B区', name_merge: '潇湘校区馆-二楼-B区', type: '1', type_name: '普通座位',
          date: { reserveType: '1', list: [{ day: '2026-12-23', times: [{ id: '1704732', status: 1, start: '07:30', end: '22:00' }] }] },
        },
      });
    }
    if (url.pathname === '/v4/Space/seat') {
      return json({ code: 0, message: '操作成功', data: { total_num: 1, free_num: 1, list: [{ id: '6519', no: 'XF2B001', area: '41', status: 1, status_name: '空闲' }] } });
    }
    if (url.pathname === '/v4/member/seat') {
      const body = JSON.parse(options.body);
      if (body.type === '1') {
        return json({ code: 0, message: '操作成功', data: { total: '1', per_page: 10, current_page: 1, last_page: 1, data: [{ id: '88001', status: '2', status_name: '使用中', no: 'XF2B001', nameMerge: '潇湘校区馆-二楼-B区', beginTime: '2026-12-23 09:00:00', endTime: '2026-12-23 12:00:00' }] } });
      }
      return json({ code: 0, message: '操作成功', data: { total: '0', data: [] } });
    }
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      posted.push({ path: url.pathname, body });
      return json({ code: 0, message: '操作成功', data: null });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const dry = await app.invoke(['--json', 'library', 'reserve', '--area', '41', '--seat', 'XF2B001', '--date', '2026-12-23', '--dry-run']);
  assert.equal(dry.exit, 0);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(posted.length, 0);

  const blocked = await app.invoke(['--json', 'library', 'reserve', '--area', '41', '--seat', 'XF2B001', '--date', '2026-12-23']);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(posted.length, 0);

  const booked = await app.invoke(['--json', 'library', 'reserve', '--area', '41', '--seat', 'XF2B001', '--date', '2026-12-23', '--yes']);
  assert.equal(booked.exit, 0);
  const confirm = posted.find(item => item.path === '/v4/space/confirm');
  assert.deepEqual(decryptAes(confirm.body), {
    seat_id: '6519', segment: '1704732', day: '2026-12-23', start_time: '', end_time: '',
  });

  const cancelled = await app.invoke(['--json', 'library', 'cancel', '88001', '--yes']);
  assert.equal(cancelled.exit, 0);
  assert.deepEqual(posted.at(-1), { path: '/v4/space/cancel', body: { id: '88001' } });

  const signed = await app.invoke(['--json', 'library', 'signin', '88001', '--yes']);
  assert.equal(signed.exit, 0);
  assert.deepEqual(decryptAes(posted.at(-1).body), { id: '88001', points: {} });

  const left = await app.invoke(['--json', 'library', 'leave', '88001', '--yes']);
  assert.equal(left.exit, 0);
  assert.equal(posted.at(-1).path, '/v4/space/leave');
  assert.deepEqual(decryptAes(posted.at(-1).body), { id: '88001', points: {} });

  const checkout = await app.invoke(['--json', 'library', 'checkout', '88001', '--yes']);
  assert.equal(checkout.exit, 0);
  assert.equal(posted.at(-1).path, '/v4/space/checkout');
});

test('library search, book detail, loans and renew use OPAC with jwt header and cookies', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/find/unify/getUnifyReruestBody') {
      assert.equal(url.searchParams.get('searchType'), '01');
      assert.equal(url.searchParams.get('keyword'), '计算机');
      assert.equal(options.headers.get('jwtOpacAuth'), OPAC_JWT);
      assert.match(options.headers.get('cookie'), /SESSION=opacsess/);
      return json({ searchItems: [], sortField: 'relevance', page: 1, rows: 10, searchFieldContent: '计算机', searchField: 'keyWord', matchMode: '2' });
    }
    if (url.pathname === '/find/unify/search') {
      const body = JSON.parse(options.body);
      assert.equal(body.searchFieldContent, '计算机');
      assert.equal(body.page, 1);
      assert.equal(body.rows, 10);
      assert.equal(options.headers.get('groupCode'), '800388');
      return json({
        success: true, message: '操作成功', errCode: 200,
        data: { numFound: 47463, searchResult: [{ recordId: 724489, title: '计算机 : 一部历史', author: '(英) 彼得·本特利著', publisher: '电子工业出版社', isbn: '978-7-121-25511-3', publishYear: '2015', langCode: 'chi', docCode: 1 }] },
      });
    }
    if (url.pathname === '/find/searchResultDetail/getDetail') {
      assert.equal(url.searchParams.get('recordId'), '724489');
      return json({
        success: true, message: '成功', errCode: 200,
        data: {
          baseMarcInfoDto: { title: '计算机', author: '(英) 彼得·本特利著', publisher: '电子工业出版社', isbn: '978-7-121-25511-3', publishYear: '2015', subject: '["计算机科学"]' },
          bean2List: [{ description: '载体形态项', fieldVal: '331页:图;23cm' }],
        },
      });
    }
    if (url.pathname === '/find/loanInfo/loanList') {
      const body = JSON.parse(options.body);
      assert.equal(body.rows, 10);
      return json({
        success: true, message: '操作成功', errCode: 200,
        data: { numFound: 1, loanNum: 50, searchResult: [{ loanId: '9001', title: '深入理解计算机系统', author: '兰德尔', loanDate: '2026-12-01', normReturnDate: '2027-01-01', locationName: '三楼借阅区', barcode: 'B001' }] },
      });
    }
    if (url.pathname === '/find/loanInfo/loanHistoryList') {
      return json({ success: true, message: '操作成功', errCode: 200, data: { numFound: 0, searchResult: [] } });
    }
    if (url.pathname === '/find/lendbook/reNew') {
      assert.deepEqual(JSON.parse(options.body), { loanIds: ['9001'] });
      return json({ success: true, message: '操作成功', errCode: 200, data: { success: 1, fail: 0, result: {} } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const search = await app.invoke(['--json', 'library', 'search', '计算机', '--limit', '10']);
  assert.equal(search.exit, 0);
  assert.equal(search.payload.data.num_found, 47463);
  assert.deepEqual(search.payload.data.search_result[0], {
    record_id: '724489', title: '计算机 : 一部历史', author: '(英) 彼得·本特利著',
    publisher: '电子工业出版社', isbn: '978-7-121-25511-3', year: '2015', lang: 'chi', doc_code: 1, collection: '',
  });

  const book = await app.invoke(['--json', 'library', 'book', '724489']);
  assert.equal(book.exit, 0);
  assert.equal(book.payload.data.title, '计算机');
  assert.deepEqual(book.payload.data.subjects, ['计算机科学']);
  assert.deepEqual(book.payload.data.fields, [{ label: '载体形态项', value: '331页:图;23cm' }]);

  const loans = await app.invoke(['--json', 'library', 'loans']);
  assert.equal(loans.exit, 0);
  assert.equal(loans.payload.data.quota, 50);
  assert.equal(loans.payload.data.loans[0].loan_id, '9001');
  assert.equal(loans.payload.data.loans[0].due_date, '2027-01-01');

  const dry = await app.invoke(['--json', 'library', 'renew', '9001', '--dry-run']);
  assert.equal(dry.exit, 0);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(app.requests.filter(request => request.options.method === 'POST' && new URL(request.url).pathname === '/find/lendbook/reNew').length, 0);

  const blocked = await app.invoke(['--json', 'library', 'renew', '9001']);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');

  const renewed = await app.invoke(['--json', 'library', 'renew', '9001', '--yes']);
  assert.equal(renewed.exit, 0);
  assert.equal(renewed.payload.data.success, 1);
});

test('auth commands accept the library platform without network access', async context => {
  const app = harness(context, async () => {
    throw new Error('unexpected network request');
  }, { session: null });

  const status = await app.invoke(['--json', 'auth', 'status', '--platform', 'library']);
  assert.equal(status.exit, 0);
  assert.equal(status.payload.data.platform, 'library');
  assert.equal(status.payload.data.session_state, 'missing');
});
