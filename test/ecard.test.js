'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');
const { signedPlatformFields } = require('../src/platforms/ecard/client');
const { decodeKeyboard, encodePassword, mapPassword } = require('../src/platforms/ecard/password');
const { BASE_URL, createState } = require('../src/platforms/ecard/session');

const IDENTITY = 'https://ca.csu.edu.cn';
const BROKER = 'https://cas.csu.edu.cn';
const TARGET_URL = `${BASE_URL}/plat-pc/?name=loginTransit`;
const START_URL = `${BASE_URL}/berserker-auth/cas/login/wisedu?targetUrl=${encodeURIComponent(TARGET_URL)}`;
const LOGIN_URL = `${IDENTITY}/authserver/login?service=${encodeURIComponent(`${BASE_URL}/berserker-auth/cas/callback/wisedu`)}`;
const TOKEN = 'mock-campus-card-session-token-only';
const KEYBOARD = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'ecard-keyboard.json'), 'utf8'));
const fakeSession = { schema_version: 1, base_url: BASE_URL, token: TOKEN };
const CARD = {
  account: '900001',
  sno: '9999700001',
  name: '示例学生甲',
  cardtype: '800#正式卡',
  lostflag: 0,
  expdate: '20401231',
  unsettle_amount: 3400,
  elec_accamt: 2300,
  db_balance: 0,
  singlelimit: 0,
  daycostlimit: 0,
  nonpwdlimit: 0,
  autotrans_flag: 1,
  autotrans_amt: 4100,
  autotrans_limite: 620,
  accinfo: [{
    type: '900001-000', name: '电****户', balance: 2300,
    singlelimit: null, daycostlimit: null, nonpwdlimit: null,
    autotrans_flag: 0, autotrans_amt: null, autotrans_limite: null,
  }],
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-ecard-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function harness(context, handler, { session = fakeSession, saved = null, env = {} } = {}) {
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
  async function invoke(args, extraEnv = {}) {
    let stdout = '';
    let stderr = '';
    const exit = await run(args, {
      env: { CSUCLI_DATA_DIR: directory, ...env, ...extraEnv },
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

test('ecard login follows CAS to ecard and saves only the platform token', async context => {
  let submitted = false;
  const app = harness(context, async (url, options) => {
    if (url.href === START_URL) return redirect(`${BROKER}/castest`);
    if (url.origin === BROKER) return redirect(LOGIN_URL);
    if (url.pathname === '/authserver/login' && options.method === 'POST') {
      submitted = true;
      assert.equal(options.body.get('username'), 'student');
      assert.ok(options.body.get('password'));
      assert.notEqual(options.body.get('password'), 'raw-password');
      return redirect(`${BASE_URL}/berserker-auth/cas/callback/wisedu?redirectUrl=x&ticket=ST-1`, {
        cookies: ['CASTGC=castgc-value; Path=/; Secure; HttpOnly'],
      });
    }
    if (url.href === LOGIN_URL) {
      return response(`<html><form id="pwdFromId" action="/authserver/login">
        <input name="username"><input name="password"><input name="captcha">
        <input id="pwdEncryptSalt" value="0011223344556677"><input name="execution" value="e1">
      </form></html>`, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/authserver/checkNeedCaptcha.htl') {
      return response('{"isNeed":false}', { headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.pathname === '/berserker-auth/cas/callback/wisedu') {
      assert.equal(submitted, true);
      return redirect(`${TARGET_URL}&synjones-auth=${TOKEN}`);
    }
    if (url.href === `${TARGET_URL}&synjones-auth=${TOKEN}`) {
      return response('<html><body>login transit</body></html>', { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/berserker-base/user') {
      assert.equal(options.headers.get('synjones-auth'), `bearer ${TOKEN}`);
      return json({
        code: 200, success: true, msg: '操作成功',
        data: { name: '示例学生甲', sno: '9999700001', account: '9999700001', cardAccount: '900001', identityName: '本科生', departmentName: '样例班01', mobile: '185****8618' },
      });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  }, { session: null, saved: { username: 'student', password: 'raw-password' } });

  const result = await app.invoke(['--json', 'ecard', 'login']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.name, '示例学生甲');
  assert.equal(result.payload.data.student_id, '9999700001');
  assert.equal(result.payload.data.reused_session, false);
  assert.deepEqual(createState(app.directory).session(), { schema_version: 1, base_url: BASE_URL, token: TOKEN });
});

test('ecard cards, bills and stats normalize cents into yuan', async context => {
  const bill = {
    jndatetimeStr: '2026-12-08 13:24:35', tranamt: 235, turnoverType: '消费', typeFrom: '2',
    resume: '示例商户-测试消费', toMerchant: '示例商户',
    payName: '持卡人消费', cardBalance: 0, ebagamt: 3157, orderId: '90000000000000000000000000000001',
    typeId: '1', labelName: '', remark: '  示例消费备注  ',
  };
  const app = harness(context, async (url, options) => {
    assert.equal(options.headers.get('synjones-auth'), `bearer ${TOKEN}`);
    if (url.pathname === '/berserker-app/ykt/tsm/getCampusCards') {
      return json({ code: 200, success: true, data: { card: [CARD] } });
    }
    if (url.pathname === '/berserker-search/search/personal/turnover') {
      assert.equal(url.searchParams.get('type'), '2');
      assert.equal(url.searchParams.get('timeFrom'), '2026-12-01');
      return json({ code: 200, success: true, data: { total: 27, size: 10, current: 1, pages: 3, records: [bill] } });
    }
    if (url.pathname === '/berserker-search/statistics/turnover/count') {
      return json({ code: 200, success: true, data: { income: 0, expenses: 235 } });
    }
    if (url.pathname === '/berserker-search/statistics/turnover') {
      const list = url.searchParams.get('type') === '2'
        ? [{ turnoverType: '消费', amount: 235, typeId: '1', nameEn: 'consume' }] : [];
      return json({ code: 200, success: true, data: list });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const cards = await app.invoke(['--json', 'ecard', 'cards']);
  assert.equal(cards.exit, 0);
  assert.equal(cards.payload.data.cards[0].balance, 34);
  assert.equal(cards.payload.data.cards[0].electronic_balance, 23);
  assert.equal(cards.payload.data.cards[0].auto_transfer.mode, 'fixed');
  assert.equal(cards.payload.data.cards[0].accounts[0].pay_account, '900001-000');

  const bills = await app.invoke(['--json', 'ecard', 'bills', '--type', 'expense', '--from', '2026-12-01', '--limit', '10']);
  assert.equal(bills.exit, 0);
  assert.equal(bills.payload.data.total, 27);
  assert.deepEqual(bills.payload.data.records[0], {
    time: '2026-12-08 13:24:35',
    type: '消费',
    amount: 2.35,
    direction: 'expense',
    description: '示例商户-测试消费',
    merchant: '示例商户',
    pay_name: '持卡人消费',
    balance: 31.57,
    card_balance: 0,
    wallet_balance: 31.57,
    order_id: '90000000000000000000000000000001',
    type_id: '1',
    label: '',
    remark: '示例消费备注',
  });

  const stats = await app.invoke(['--json', 'ecard', 'stats', '--from', '2026-12-01', '--to', '2026-12-31']);
  assert.equal(stats.exit, 0);
  assert.equal(stats.payload.data.expenses, 2.35);
  assert.equal(stats.payload.data.income, 0);
  assert.deepEqual(stats.payload.data.expense_categories, [
    { name: '消费', amount: 2.35, type_id: '1', name_en: 'consume' },
  ]);
});

test('ecard writes require confirmation and honor dry-run', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/berserker-app/ykt/tsm/getCampusCards') {
      return json({ code: 200, success: true, data: { card: [CARD] } });
    }
    if (url.pathname === '/berserker-app/frontInfo') {
      return json({ code: 200, success: true, data: { getFrontConfig: '{}', getEcardConfig: '{}' } });
    }
    if (url.pathname === '/berserker-app/ykt/tsm/lostCard' && options.method === 'POST') {
      return json({ code: 200, success: true, data: { retcode: '0', errmsg: '挂失成功' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const dry = await app.invoke(['--json', 'ecard', 'lost', '--dry-run']);
  assert.equal(dry.exit, 0);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(dry.payload.data.details['卡账户'], '900001');
  assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 0);

  const blocked = await app.invoke(['--json', 'ecard', 'lost']);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 0);

  const done = await app.invoke(['--json', 'ecard', 'lost', '--yes']);
  assert.equal(done.exit, 0);
  const post = app.requests.find(request => request.options.method === 'POST');
  assert.equal(new URL(post.url).pathname, '/berserker-app/ykt/tsm/lostCard');
  assert.deepEqual(JSON.parse(post.options.body), { account: '900001' });
  assert.equal(done.payload.data.retcode, '0');
  assert.equal(done.payload.data.message, '挂失成功');
});

test('ecard unlost encodes the query password with the school keyboard', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/berserker-app/ykt/tsm/getCampusCards') {
      return json({ code: 200, success: true, data: { card: [CARD] } });
    }
    if (url.pathname === '/berserker-app/frontInfo') {
      return json({ code: 200, success: true, data: { getFrontConfig: '{}', getEcardConfig: '{}' } });
    }
    if (url.pathname === '/berserker-secure/keyboard') {
      assert.equal(url.searchParams.get('type'), 'Number');
      return json({ code: 200, success: true, data: KEYBOARD });
    }
    if (url.pathname === '/berserker-app/ykt/tsm/unlostCard' && options.method === 'POST') {
      return json({ code: 200, success: true, data: { retcode: '0', errmsg: '解挂成功' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const done = await app.invoke(
    ['--json', 'ecard', 'unlost', '--yes'],
    { CSUCLI_ECARD_PASSWORD: '951247' },
  );
  assert.equal(done.exit, 0);
  const post = app.requests.find(request => request.options.method === 'POST');
  assert.deepEqual(JSON.parse(post.options.body), {
    account: '900001',
    pwd: `1$1$KLMNPQ$1$${KEYBOARD.uuid}`,
    pwdType: 1,
  });
});

test('ecard limits, autotransfer and transfer build the documented payloads', async context => {
  const posted = [];
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/berserker-app/ykt/tsm/getCampusCards') {
      return json({ code: 200, success: true, data: { card: [CARD] } });
    }
    if (url.pathname === '/berserker-app/ykt/tsm/queryCardByTransfer') {
      return json({
        code: 200, success: true,
        data: [
          { code: 'CARD', account: '900001', payacc: '###', name: null, db_balance: 0, unsettle_amount: 5000, lostflag: 0, canTransferOut: '1' },
          { code: 'ACCOUNT', account: '900001', payacc: '900001-000', name: '电子支付帐户', elec_accamt: 880, lostflag: 0, canTransferOut: '1' },
        ],
      });
    }
    if (url.pathname === '/berserker-app/frontInfo') {
      return json({ code: 200, success: true, data: { getFrontConfig: '{}', getEcardConfig: '{}' } });
    }
    if (options.method === 'POST') {
      posted.push({ path: url.pathname, body: JSON.parse(options.body) });
      return json({ code: 200, success: true, data: { retcode: '0', errmsg: '成功' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const limits = await app.invoke([
    '--json', 'ecard', 'limits', 'set', '--account', '900001-000',
    '--daily', '100', '--single', '50', '--nonpwd', '20', '--yes',
  ]);
  assert.equal(limits.exit, 0);
  assert.deepEqual(posted.at(-1), {
    path: '/berserker-app/ykt/tsm/payLimiteModify',
    body: { account: '900001', acctype: '000', daycostlimit: 10000, nonpwdlimit: 2000, singlelimit: 5000 },
  });

  const auto = await app.invoke([
    '--json', 'ecard', 'autotransfer', 'set', '--flag', '2', '--amount', '100', '--limit', '30', '--yes',
  ]);
  assert.equal(auto.exit, 0);
  assert.deepEqual(posted.at(-1), {
    path: '/berserker-app/ykt/tsm/modifyAcc',
    body: { account: '900001', autotransFlag: 2, autotransAmt: 10000, autotransLimite: 3000 },
  });

  const transfer = await app.invoke(['--json', 'ecard', 'transfer', '--amount', '10', '--yes']);
  assert.equal(transfer.exit, 0);
  assert.deepEqual(posted.at(-1), {
    path: '/berserker-app/ykt/tsm/cardTransfer',
    body: {
      dstCardAccount: '900001', srcCardAccount: '900001', tranamt: 10,
      src_acctype: '###', dst_acctype: '900001-000',
    },
  });

  const refund = await app.invoke([
    '--json', 'ecard', 'refund', '90000000000000000000000000000001',
    '--amount', '0.79', '--reason', '测试原因', '--explain', '测试说明', '--yes',
  ]);
  assert.equal(refund.exit, 0);
  assert.deepEqual(posted.at(-1), {
    path: '/berserker-app/refundOrder/refundTrjn',
    body: {
      orderId: '90000000000000000000000000000001',
      tranamt: '79.00',
      applyReason: '测试原因',
      applyExplain: '测试说明',
    },
  });
});

test('ecard keyboard password encoding maps digits through the shuffled keyboard', () => {
  const keyboard = decodeKeyboard(KEYBOARD);
  assert.deepEqual(keyboard.digits, [9, 5, 1, 2, 4, 7, 8, 3, 6, 0]);
  assert.equal(keyboard.characters, 'KLMNPQRSTU');
  assert.equal(mapPassword('951247', keyboard), 'KLMNPQ');
  assert.equal(encodePassword('951247', keyboard), `1$1$KLMNPQ$1$${KEYBOARD.uuid}`);
  assert.throws(() => mapPassword('12ab56', keyboard), /6 位数字/);
  assert.throws(() => decodeKeyboard({
    uuid: 'u', numberKeyboard: '0123456789', numberKeyboardImage: Array.from({ length: 10 }, () => 'AAAA'),
  }), error => error.code === 'ECARD_KEYBOARD_UNREADABLE');
});

test('auth commands accept the ecard platform without network access', async context => {
  const app = harness(context, async () => {
    throw new Error('unexpected network request');
  }, { session: null });

  const status = await app.invoke(['--json', 'auth', 'status', '--platform', 'ecard']);
  assert.equal(status.exit, 0);
  assert.equal(status.payload.data.platform, 'ecard');
  assert.equal(status.payload.data.session_state, 'missing');
});

test('recharge signature matches the PC web client algorithm', () => {
  const fields = signedPlatformFields({
    feeitemid: '401', appid: '56321', tranamt: 1, source: 'pc',
    'synjones-auth': 'bearer token', yktcard: '900001', synAccessSource: '',
  }, { timestamp: '20261223010000', nonce: 'abc123' });
  assert.equal(fields.APP_ID, '56321');
  assert.equal(fields.SIGN_TYPE, 'SHA256');
  assert.equal(fields.TIMESTAMP, '20261223010000');
  assert.equal(fields.NONCE, 'abc123');
  const expected = createHash('sha256').update(
    'APP_ID=56321&NONCE=abc123&SIGN_TYPE=SHA256&TIMESTAMP=20261223010000&appid=56321&' +
    'feeitemid=401&source=pc&synjones-auth=bearer token&tranamt=1&yktcard=900001&' +
    'SECRET_KEY=0osTIhce7uPvDKHz6aa67bhCukaKoYl4',
  ).digest('hex').toUpperCase();
  assert.equal(fields.SIGN, expected);
});

test('ecard recharge creates an order and returns the payment page link', async context => {
  const orderId = '90000000000000000002';
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/berserker-app/frontInfo') {
      return json({ code: 200, success: true, data: { getFrontConfig: '{"recharge":"401"}', getEcardConfig: '{}' } });
    }
    if (url.pathname === '/charge/feeitem/singleFeeitem') {
      assert.equal(url.searchParams.get('feeitemid'), '401');
      return json({ code: 200, msg: 'success', feeitem: { feeitemid: 401, name: '一卡通充值', layout: '10,20,50,100,200' } });
    }
    if (url.pathname === '/berserker-app/ykt/tsm/queryCard') {
      assert.equal(url.searchParams.get('scene'), 'recharge');
      return json({ code: 200, success: true, data: { card: [CARD] } });
    }
    if (url.pathname === '/charge/order/thirdOrder' && options.method === 'POST') {
      const body = new URLSearchParams(options.body);
      assert.equal(body.get('feeitemid'), '401');
      assert.equal(body.get('appid'), '56321');
      assert.equal(body.get('tranamt'), '1');
      assert.equal(body.get('source'), 'pc');
      assert.equal(body.get('yktcard'), '900001');
      assert.equal(body.get('synjones-auth'), `bearer ${TOKEN}`);
      assert.equal(body.get('APP_ID'), '56321');
      assert.equal(body.get('SIGN_TYPE'), 'SHA256');
      assert.match(body.get('SIGN'), /^[0-9A-F]{64}$/);
      return redirect(`${BASE_URL}/payment-pc?orderid=${orderId}&token=${TOKEN}`);
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const dry = await app.invoke(['--json', 'ecard', 'recharge', '--amount', '1', '--dry-run']);
  assert.equal(dry.exit, 0);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(dry.payload.data.details['充值金额'], '1.00');
  assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 0);

  const blocked = await app.invoke(['--json', 'ecard', 'recharge', '--amount', '1']);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 0);

  const done = await app.invoke(['--json', 'ecard', 'recharge', '--amount', '1', '--yes']);
  assert.equal(done.exit, 0);
  assert.equal(done.payload.data.order_id, orderId);
  assert.equal(done.payload.data.amount, 1);
  assert.equal(done.payload.data.target, '900001');
  assert.equal(done.payload.data.payment_url, `${BASE_URL}/payment-pc?orderid=${orderId}&token=${TOKEN}`);
});

test('ecard orders and cancel-order handle recharge orders', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/charge/order/personal_data') {
      return json({
        code: 200, msg: 'success',
        orderList: [{
          orderid: '90000000000000000003', tranamt: 50, actulamt: 50, status: 1,
          commitdate: '2026-08-31 19:27:49', successdate: '2026-08-31 19:27:58',
          payexpdate: '2026-08-31 19:57:52', payid: 101, third_party: '900001', source: 'app',
        }],
      });
    }
    if (url.pathname === '/charge/order/deleteOrder' && options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body), { orderid: '90000000000000000002', synAccessSource: 'pc' });
      return json({ code: 200, msg: '取消成功' });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const orders = await app.invoke(['--json', 'ecard', 'orders']);
  assert.equal(orders.exit, 0);
  assert.deepEqual(orders.payload.data.orders[0], {
    order_id: '90000000000000000003',
    amount: 50,
    paid_amount: 50,
    status: 1,
    created_at: '2026-08-31 19:27:49',
    paid_at: '2026-08-31 19:27:58',
    expires_at: '2026-08-31 19:57:52',
    pay_id: 101,
    card: '900001',
    source: 'app',
  });

  const dry = await app.invoke(['--json', 'ecard', 'cancel-order', '90000000000000000002', '--dry-run']);
  assert.equal(dry.exit, 0);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 0);

  const done = await app.invoke(['--json', 'ecard', 'cancel-order', '90000000000000000002', '--yes']);
  assert.equal(done.exit, 0);
  assert.equal(done.payload.data.message, '取消成功');
});

test('ecard recharge --pay wechat starts payment and returns the QR link', async context => {
  const orderId = '90000000000000000004';
  let paymentResponse = { code: 200, data: { qrCodeUrl: 'weixin://wxpay/bizpayurl?pr=test123' } };
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/berserker-app/frontInfo') {
      return json({ code: 200, success: true, data: { getFrontConfig: '{"recharge":"401"}', getEcardConfig: '{}' } });
    }
    if (url.pathname === '/charge/feeitem/singleFeeitem') {
      return json({ code: 200, msg: 'success', feeitem: { feeitemid: 401, name: '一卡通充值' } });
    }
    if (url.pathname === '/berserker-app/ykt/tsm/queryCard') {
      return json({ code: 200, success: true, data: { card: [CARD] } });
    }
    if (url.pathname === '/charge/order/thirdOrder' && options.method === 'POST') {
      return redirect(`${BASE_URL}/payment-pc?orderid=${orderId}&token=${TOKEN}`);
    }
    if (url.pathname === '/charge/pay/getpayinfo') {
      assert.equal(url.searchParams.get('orderid'), orderId);
      return json({
        code: 200, msg: 'success',
        order: { orderid: orderId, tranamt: 1, feeitemid: 401, third_party: '900001', payexpdate: '2026-12-23 02:10:00' },
        payList: [
          { payid: 63, code: 'BANKCARD', name: '银行卡' },
          { payid: 101, code: 'CAMPUSCARD', name: '微信' },
          { payid: 102, code: 'CAMPUSCARD', name: '支付宝' },
        ],
      });
    }
    if (url.pathname === '/blade-pay/pay' && options.method === 'POST') {
      const body = new URLSearchParams(options.body);
      assert.equal(body.get('paytypeid'), '101');
      assert.equal(body.get('paytype'), 'CAMPUSCARD');
      assert.equal(body.get('paystep'), '2');
      assert.equal(body.get('orderid'), orderId);
      assert.equal(body.get('redirect_url'), `${BASE_URL}/payment-pc/result`);
      assert.equal(body.get('APP_ID'), '56321');
      assert.match(body.get('SIGN'), /^[0-9A-F]{64}$/);
      assert.equal(options.headers.get('synjones-auth'), `bearer ${TOKEN}`);
      return json(paymentResponse);
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const done = await app.invoke(['--json', 'ecard', 'recharge', '--amount', '1', '--pay', 'wechat', '--yes']);
  assert.equal(done.exit, 0);
  assert.equal(done.payload.data.order_id, orderId);
  assert.equal(done.payload.data.pay_method, '微信');
  assert.equal(done.payload.data.qr_code_url, 'weixin://wxpay/bizpayurl?pr=test123');

  const failures = [
    [{ code: 60041, msg: '不在服务时间内 https://payment.example?token=synthetic' }, 'ECARD_PAYMENT_ERROR'],
    [{ code: 200, data: {} }, 'UPSTREAM_RESPONSE'],
  ];
  for (const [response, expectedCode] of failures) {
    paymentResponse = response;
    const offset = app.requests.length;
    const failed = await app.invoke(['--json', 'ecard', 'recharge', '--amount', '1', '--pay', 'wechat', '--yes']);
    assert.equal(failed.exit, 1);
    assert.equal(failed.payload.ok, false);
    assert.equal(failed.payload.error.code, expectedCode);
    assert.deepEqual(failed.payload.error.details, { stage: 'start_payment', order_id: orderId, order_created: true });
    assert.doesNotMatch(JSON.stringify(failed.payload), /token|qr_code_url|payment_url/i);
    assert.deepEqual(app.requests.slice(offset).filter(request => request.options.method === 'POST')
      .map(request => request.url.pathname), ['/charge/order/thirdOrder', '/blade-pay/pay']);
  }
});

test('ecard pay starts or rejects payment for an existing order', async context => {
  const orderId = '90000000000000000004';
  let paymentResponse = { code: 200, data: { qrCodeUrl: 'https://qr.alipay.com/test' } };
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/charge/pay/getpayinfo') {
      return json({
        code: 200, msg: 'success',
        order: { orderid: orderId, tranamt: 1, feeitemid: 401, third_party: '900001' },
        payList: [
          { payid: 101, code: 'CAMPUSCARD', name: '微信' },
          { payid: 102, code: 'CAMPUSCARD', name: '支付宝' },
        ],
      });
    }
    if (url.pathname === '/blade-pay/pay' && options.method === 'POST') {
      const body = new URLSearchParams(options.body);
      assert.equal(body.get('paytypeid'), '102');
      assert.equal(body.get('orderid'), orderId);
      return json(paymentResponse);
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const dry = await app.invoke(['--json', 'ecard', 'pay', orderId, '--method', 'alipay', '--dry-run']);
  assert.equal(dry.exit, 0);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 0);

  const done = await app.invoke(['--json', 'ecard', 'pay', orderId, '--method', 'alipay', '--yes']);
  assert.equal(done.exit, 0);
  assert.equal(done.payload.data.pay_method, '支付宝');
  assert.equal(done.payload.data.qr_code_url, 'https://qr.alipay.com/test');

  paymentResponse = { code: 60041, msg: '不在服务时间内,服务时间:02:30-23:30' };
  const closed = await app.invoke(['--json', 'ecard', 'pay', orderId, '--method', 'alipay', '--yes']);
  assert.equal(closed.exit, 1);
  assert.equal(closed.payload.ok, false);
  assert.equal(closed.payload.error.code, 'ECARD_PAYMENT_ERROR');
  assert.match(closed.payload.error.message, /服务时间/);
});
