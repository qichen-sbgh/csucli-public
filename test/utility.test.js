'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');
const { parseWechatCode } = require('../src/platforms/utility/login');
const { BASE_URL, TENANT_CODE, createState } = require('../src/platforms/utility/session');

const API = `${BASE_URL}/usc_service`;
const fixedTime = new Date('2026-12-20T12:00:00Z');
const fakeSession = {
  schema_version: 1,
  base_url: BASE_URL,
  tenant_code: TENANT_CODE,
  token: 'fixture-usc-token-123456',
  user_id: '10001',
};
const room = {
  roomId: 'room-1',
  campusName: '\u200c示例校区\u200c',
  buildingName: '样例楼A',
  floorNum: '7',
  roomNo: '0707',
  roomName: '样例楼A0707',
  eleBalance: 24.63,
  waterBalance: 8.75,
  eleAmount: 0.713,
  waeAmount: 4.21,
  eleDaily: 2.26,
  waterDaily: 0.34,
  eleLastTime: '2026-12-20 07:10:11',
  waterLastTime: '2026-12-20 07:10:11',
  queryCount: 1,
};
const wechatAuthLocation = 'https://open.weixin.qq.com/connect/oauth2/authorize?' +
  'appid=wx-fixture&redirect_uri=http%3A%2F%2Fznu-hip.csu.edu.cn%2Fapi%2Fwechat%2Fauth' +
  '&response_type=code&scope=snsapi_userinfo&state=fixture#wechat_redirect';

const json = data => Response.json(data);
const redirect = location => new Response(null, { status: 302, headers: { Location: location } });
const unauthorized = () => new Response(null, { status: 401 });

function tempDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-utility-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function harness(context, handler, { session = fakeSession } = {}) {
  const directory = tempDirectory(context);
  if (session) createState(directory).saveSession(session);
  const requests = [];

  async function invoke(args, { answers } = {}) {
    let stdout = '';
    let stderr = '';
    const prompts = [];
    const notes = [];
    const remaining = [...(answers || [])];
    const io = {
      interactive: answers !== undefined,
      note(message) { notes.push(message); },
      async ask(message) {
        prompts.push(message);
        assert.ok(remaining.length, `Unexpected prompt: ${message}`);
        return remaining.shift();
      },
      async captcha() { assert.fail('Unexpected CAPTCHA prompt'); },
    };
    const exit = await run(args, {
      env: { CSUCLI_DATA_DIR: directory },
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } },
      io,
      fetchImpl: async (url, options) => {
        assert.equal(options.redirect, 'manual');
        requests.push({ url, options, method: options.method || 'GET' });
        return handler(url, options);
      },
      credentialStore: {
        supported: true,
        get: () => null,
        save() {},
        clear() { return false; },
      },
      now: () => fixedTime,
    });
    let payload = null;
    if (args.includes('--json') && stdout) payload = JSON.parse(stdout);
    return { exit, stdout, stderr, prompts, notes, payload };
  }

  return { directory, invoke, requests, state: () => createState(directory) };
}

test('parseWechatCode accepts callback URLs, query strings and raw codes', () => {
  assert.equal(
    parseWechatCode('https://znu-hip.csu.edu.cn/?code=fixture-code&tenantCode=S10352'),
    'fixture-code',
  );
  assert.equal(parseWechatCode('code=fixture-code&tenantCode=S10352'), 'fixture-code');
  assert.equal(parseWechatCode('fixture-code'), 'fixture-code');
  assert.throws(() => parseWechatCode(' '), error => error.code === 'AUTH_FAILED');
  assert.throws(() => parseWechatCode('https://znu-hip.csu.edu.cn/?tenantCode=S10352'), error => error.code === 'AUTH_FAILED');
});

test('utility login uses wechat oauth QR callback and stores only the service session', async context => {
  const app = harness(context, async (url, options) => {
    if (url.href.startsWith(`${BASE_URL}/api/wechat/auth`)) {
      assert.equal(url.searchParams.get('tenantCode'), TENANT_CODE);
      assert.equal(url.searchParams.get('frontUrl'), `${BASE_URL}/`);
      return redirect(wechatAuthLocation);
    }
    if (url.pathname === '/api/wechat/openid') {
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.get('tenantCode'), TENANT_CODE);
      assert.equal(url.searchParams.get('code'), 'fixture-code');
      assert.equal(url.searchParams.get('tenantCode'), TENANT_CODE);
      return json({ code: 200, data: { openid: 'fixture-openid' } });
    }
    if (url.pathname === '/api/wap/vcard/user-info') {
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.get('tenantCode'), TENANT_CODE);
      assert.equal(options.headers.get('userCode'), 'fixture-openid');
      return json({ code: 200, data: { real_name: '测试用户', user_id: 'vc-1' } });
    }
    if (url.pathname === '/api/wap/vcard/user-authorize') {
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.get('userCode'), 'fixture-openid');
      return json({ code: 200, data: { saas_wap_token: 'fixture-saas-token' } });
    }
    if (url.pathname === '/usc_service/openApi/goliveplus/mobileLogin') {
      assert.equal(options.headers.get('tenantCode'), TENANT_CODE);
      assert.equal(url.searchParams.get('saas_wap_token'), 'fixture-saas-token');
      assert.equal(url.searchParams.get('tenantCode'), TENANT_CODE);
      assert.equal(url.searchParams.get('point_url'), `${BASE_URL}/saas_wap/`);
      assert.equal(url.searchParams.get('time'), String(fixedTime.getTime()));
      return redirect(`${BASE_URL}/usc_web/mobile/pages/preposition?token=fixture-usc-token-123456`);
    }
    if (url.pathname === '/usc_service/getInfo') {
      assert.equal(options.headers.get('Authorization'), 'Bearer fixture-usc-token-123456');
      return json({
        code: 200,
        user: { userId: '10001', password: 'do-not-leak', phonenumber: 'do-not-leak' },
      });
    }
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${url.href}`);
  }, { session: null });

  const login = await app.invoke(['utility', 'login'], {
    answers: ['https://znu-hip.csu.edu.cn/?code=fixture-code&tenantCode=S10352'],
  });
  assert.equal(login.exit, 0);
  assert.match(login.stdout, /登录成功/);
  assert.deepEqual(login.prompts, ['授权后的回调链接或 code（输入不回显）：']);
  assert.ok(login.notes.some(note => note.includes('请使用微信扫码授权')));
  assert.ok(login.notes.some(note => note.includes(wechatAuthLocation)));
  const qrNote = login.notes.find(note => note.startsWith('登录二维码图片已保存：'));
  assert.ok(qrNote);
  const qrFile = qrNote.slice('登录二维码图片已保存：'.length);
  const png = fs.readFileSync(qrFile);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(path.basename(qrFile).startsWith('utility-login-'), true);
  assert.ok(!login.notes.some(note => note.includes('fixture-code')));
  const saved = JSON.parse(fs.readFileSync(path.join(app.directory, 'sessions', 'utility.json'), 'utf8'));
  assert.deepEqual(saved, {
    schema_version: 1,
    base_url: BASE_URL,
    tenant_code: TENANT_CODE,
    token: 'fixture-usc-token-123456',
    user_id: '10001',
  });
  assert.doesNotMatch(login.stdout + login.stderr + JSON.stringify(login.notes), /do-not-leak|fixture-openid|fixture-saas-token/);
});

test('utility login reuses a verified session and requires an interactive terminal for QR login', async context => {
  const reused = harness(context, async url => {
    assert.equal(url.pathname, '/usc_service/getInfo');
    return json({ code: 200, user: { userId: '10001' } });
  });
  const result = await reused.invoke(['utility', 'login'], { answers: [] });
  assert.equal(result.exit, 0);
  assert.match(result.stdout, /已有有效水电平台会话/);
  assert.equal(result.prompts.length, 0);

  const blocked = harness(context, async () => {
    throw new Error('Unexpected request');
  }, { session: null });
  const failure = await blocked.invoke(['--json', 'utility', 'login']);
  assert.equal(failure.exit, 2);
  assert.equal(failure.payload.error.code, 'INTERACTIVE_REQUIRED');
});

test('utility status verifies the session and logout removes the local session', async context => {
  const app = harness(context, async url => {
    assert.equal(url.pathname, '/usc_service/getInfo');
    return json({ code: 200, user: { userId: '10001' } });
  });
  const verified = await app.invoke(['--json', 'utility', 'status', '--verify']);
  assert.equal(verified.exit, 0);
  assert.equal(verified.payload.data.session_state, 'verified');
  const logout = await app.invoke(['--json', 'utility', 'logout']);
  assert.equal(logout.exit, 0);
  assert.equal(logout.payload.data.removed, true);
  assert.equal(fs.existsSync(path.join(app.directory, 'sessions', 'utility.json')), false);
});

test('utility rooms and balance normalize room fields without exposing personal account data', async context => {
  const app = harness(context, async (url, options) => {
    assert.equal(options.headers.get('Authorization'), 'Bearer fixture-usc-token-123456');
    if (url.pathname === '/usc_service/base/roomUser/selectRoomListByUserId') {
      assert.equal(url.searchParams.get('userId'), '10001');
      return json({ code: 200, data: [room] });
    }
    if (url.pathname === '/usc_service/water/order/getWaterUserInfo') {
      return json({
        code: 200,
        data: {
          nickName: '敏感昵称',
          userTypeName: '系统用户',
          hotWaterPrice: 44,
          balance: 12.5,
        },
      });
    }
    throw new Error(`Unexpected request: ${url.href}`);
  });

  const rooms = await app.invoke(['--json', 'utility', 'rooms']);
  assert.equal(rooms.exit, 0);
  assert.equal(rooms.payload.data.rooms.length, 1);
  assert.equal(rooms.payload.data.rooms[0].campus, '示例校区');
  assert.equal(rooms.payload.data.rooms[0].address, '示例校区 样例楼A 7楼 0707');
  assert.equal(rooms.payload.data.rooms[0].ele_balance, 24.63);
  assert.equal(rooms.payload.data.rooms[0].rechargeable, true);

  const balance = await app.invoke(['--json', 'utility', 'balance']);
  assert.equal(balance.exit, 0);
  assert.equal(balance.payload.data.room.address, '示例校区 样例楼A 7楼 0707');
  assert.deepEqual(balance.payload.data.hot_water, {
    balance: 12.5, price: 44, user_type: '系统用户',
  });
  const text = JSON.stringify(balance.payload) + JSON.stringify(rooms.payload);
  assert.doesNotMatch(text, /敏感昵称|10000000101|do-not-leak|fixture-usc-token/);
});

test('utility usage sends yyyymmdd dates and returns summary plus sorted daily rows', async context => {
  const app = harness(context, async url => {
    if (url.pathname === '/usc_service/base/roomUser/selectRoomListByUserId') {
      return json({ code: 200, data: [room] });
    }
    if (url.pathname === '/usc_service/base/record/querySumUsageByTime') {
      assert.equal(url.searchParams.get('buildId'), 'room-1');
      assert.equal(url.searchParams.get('startTimeStr'), '20261214');
      assert.equal(url.searchParams.get('endTimeStr'), '20261220');
      return json({
        code: 200,
        data: {
          eleSumUsage: 2.5,
          eleSumAmount: 1.55,
          waterSumUsage: 0.2,
          waterAmount: 0.71,
          list: [
            {
              createdTime: '2026-12-19 00:00:00', meterTypeName: '电表',
              energyUsage: '1.20', trueAmount: '0.74', reading: '100', lastReading: '98.8',
            },
            {
              createdTime: '2026-12-20 00:00:00', meterTypeName: '水表',
              energyUsage: '0.20', trueAmount: '0.71', reading: '20', lastReading: '19.8',
            },
          ],
        },
      });
    }
    throw new Error(`Unexpected request: ${url.href}`);
  });
  const result = await app.invoke(['--json', 'utility', 'usage', '--days', '7']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.from, '2026-12-14');
  assert.equal(result.payload.data.to, '2026-12-20');
  assert.deepEqual(result.payload.data.electricity, { usage: 2.5, amount: 1.55 });
  assert.deepEqual(result.payload.data.water, { usage: 0.2, amount: 0.71 });
  assert.equal(result.payload.data.daily[0].date, '2026-12-20');
  assert.equal(result.payload.data.daily[0].meter_type, '水表');
  assert.equal(result.payload.data.daily[1].date, '2026-12-19');
});

test('utility records supports electricity and hot-water record types', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/usc_service/base/roomUser/selectRoomListByUserId') {
      return json({ code: 200, data: [room] });
    }
    if (url.pathname === '/usc_service/base/order/page') {
      assert.equal(url.searchParams.get('buildId'), 'room-1');
      assert.equal(url.searchParams.get('startTimeStr'), '2026-12-14');
      assert.equal(url.searchParams.get('endTimeStr'), '2026-12-20');
      assert.equal(url.searchParams.get('current'), '1');
      assert.equal(url.searchParams.get('size'), '10');
      assert.equal(url.searchParams.get('orderType'), '0');
      assert.equal(url.searchParams.get('payMethod'), '1');
      assert.equal(url.searchParams.get('payStatus'), '2');
      return json({
        code: 200,
        data: {
          total: 1,
          records: [{
            tradeOrderNo: 'ORD-1', payAmount: '20.00', payMethodDetail: 11,
            payTime: '2026-12-19 10:00:00', accountAddress: '示例校区 样例楼A 7楼 0707',
          }],
        },
      });
    }
    if (url.pathname === '/usc_service/water/order/getPage') {
      assert.equal(options.method, 'GET');
      assert.equal(url.searchParams.get('userId'), '10001');
      return json({
        code: 200,
        data: {
          amount: 10,
          page: {
            total: 1,
            records: [{ orderNo: 'HW-1', payAmount: '10.00', payMethodDetail: 12, payTime: '2026-12-18 09:00:00' }],
          },
        },
      });
    }
    if (url.pathname === '/usc_service/water/energyRecord/getPage') {
      return json({
        code: 200,
        data: {
          amount: 2.5,
          daily: 12.5,
          recordPage: {
            total: 1,
            records: [{
              updatedTime: '2026-12-18 09:30:00', energyUsage: '12.5', price: '0.2',
              trueAmount: '2.50', afterAmount: '8.00',
            }],
          },
        },
      });
    }
    throw new Error(`Unexpected request: ${url.href}`);
  });

  const electricity = await app.invoke(['--json', 'utility', 'records', '--kind', 'electricity', '--days', '7', '--limit', '10']);
  assert.equal(electricity.exit, 0);
  assert.equal(electricity.payload.data.records[0].order_no, 'ORD-1');
  assert.equal(electricity.payload.data.records[0].method, '微信');
  assert.equal(electricity.payload.data.total, 1);

  const hotWater = await app.invoke(['--json', 'utility', 'records', '--kind', 'hot-water', '--days', '7']);
  assert.equal(hotWater.exit, 0);
  assert.equal(hotWater.payload.data.records[0].order_no, 'HW-1');
  assert.equal(hotWater.payload.data.records[0].method, '支付宝');

  const usage = await app.invoke(['--json', 'utility', 'records', '--kind', 'hot-water-usage', '--days', '7']);
  assert.equal(usage.exit, 0);
  assert.equal(usage.payload.data.usage_liters, 12.5);
  assert.equal(usage.payload.data.records[0].amount, 2.5);

  const invalidRoom = await app.invoke(['--json', 'utility', 'records', '--kind', 'hot-water', '--room', 'room-1']);
  assert.equal(invalidRoom.exit, 2);
  assert.equal(invalidRoom.payload.error.code, 'INVALID_INPUT');
});

test('utility recharge supports dry-run, confirmation, payment URL and no reordering on missing URL', async context => {
  let paymentResponse = { code: 200, data: 'https://pay.example/cashier/fixture' };
  let postCount = 0;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/usc_service/base/roomUser/selectRoomListByUserId') {
      return json({ code: 200, data: [room] });
    }
    if (url.pathname === '/usc_service/openApi/QglPay/createSYTPayOrder') {
      postCount += 1;
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.get('Authorization'), 'Bearer fixture-usc-token-123456');
      assert.equal(options.headers.get('Content-Type'), 'application/json; charset=UTF-8');
      assert.deepEqual(JSON.parse(options.body), {
        userId: '10001',
        buildId: 'room-1',
        orderType: 0,
        payMethod: 1,
        accountOrderType: '0',
        orderAmount: 20,
      });
      return json(paymentResponse);
    }
    throw new Error(`Unexpected request: ${url.href}`);
  });

  const preview = await app.invoke(['--json', 'utility', 'recharge', '--amount', '20', '--dry-run']);
  assert.equal(preview.exit, 0);
  assert.equal(preview.payload.data.dry_run, true);
  assert.equal(preview.payload.data.details['充值金额'], '20.00');
  assert.equal(postCount, 0);

  const unconfirmed = await app.invoke(['--json', 'utility', 'recharge', '--amount', '20']);
  assert.equal(unconfirmed.exit, 2);
  assert.equal(unconfirmed.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(postCount, 0);

  const paid = await app.invoke(['--json', 'utility', 'recharge', '--amount', '20', '--yes']);
  assert.equal(paid.exit, 0);
  assert.equal(paid.payload.data.payment_url, 'https://pay.example/cashier/fixture');
  assert.equal(paid.payload.data.amount, 20);
  assert.equal(postCount, 1);
  assert.doesNotMatch(JSON.stringify(paid.payload), /fixture-usc-token/);

  paymentResponse = { code: 200, data: null };
  const missing = await app.invoke(['--json', 'utility', 'recharge', '--amount', '20', '--yes']);
  assert.equal(missing.exit, 1);
  assert.equal(missing.payload.error.code, 'UPSTREAM_RESPONSE');
  assert.deepEqual(missing.payload.error.details, { stage: 'create_payment', order_created: true });
  assert.equal(postCount, 2);

  const invalidAmount = await app.invoke(['--json', 'utility', 'recharge', '--amount', '0', '--yes']);
  assert.equal(invalidAmount.exit, 2);
  assert.equal(invalidAmount.payload.error.code, 'INVALID_INPUT');
});

test('utility requires a session and maps expired sessions to AUTH_EXPIRED', async context => {
  const missing = harness(context, async () => {
    throw new Error('Unexpected request');
  }, { session: null });
  const noSession = await missing.invoke(['--json', 'utility', 'rooms']);
  assert.equal(noSession.exit, 4);
  assert.equal(noSession.payload.error.code, 'AUTH_REQUIRED');

  const expired = harness(context, async () => unauthorized());
  const result = await expired.invoke(['--json', 'utility', 'rooms']);
  assert.equal(result.exit, 4);
  assert.equal(result.payload.error.code, 'AUTH_EXPIRED');
  assert.doesNotMatch(JSON.stringify(result.payload), /fixture-usc-token/);
});
