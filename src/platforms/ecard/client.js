'use strict';

const { createHash } = require('node:crypto');
const { CommandError, invalid, object } = require('../../core/errors');
const { discardBody, jsonBody } = require('../../core/http');
const { BASE_URL } = require('./session');
const { decodeKeyboard, encodePassword, mapPassword } = require('./password');

const AUTO_TRANSFER_MODES = { 0: 'off', 1: 'fixed', 2: 'limited' };
const RECHARGE_APP_ID = '56321';
const RECHARGE_SECRET_KEY = '0osTIhce7uPvDKHz6aa67bhCukaKoYl4';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function authExpired() {
  return new CommandError('AUTH_EXPIRED', '校园卡会话已失效，请运行 csucli ecard login 重新登录。', { exit: 4 });
}

function money(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) / 100 : null;
}

function cents(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw invalid('金额必须是非负数字。');
  return Math.round(number * 100);
}

function text(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function amount(value, label = '金额') {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw invalid(`${label}必须是非负数字。`);
  return number;
}

function compactTimestamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function randomNonce() {
  return Math.random().toString(36).slice(2);
}

function signedPlatformFields(fields, { timestamp = compactTimestamp(), nonce = randomNonce() } = {}) {
  const payload = {
    ...fields,
    APP_ID: RECHARGE_APP_ID,
    TIMESTAMP: timestamp,
    SIGN_TYPE: 'SHA256',
    NONCE: nonce,
  };
  const raw = Object.keys(payload).sort()
    .filter(key => key !== 'SIGN' && key !== 'SECRET_KEY')
    .filter(key => {
      const value = payload[key];
      return value || value === 0;
    })
    .map(key => `${key}=${payload[key]}&`)
    .join('') + `SECRET_KEY=${RECHARGE_SECRET_KEY}`;
  payload.SIGN = createHash('sha256').update(raw).digest('hex').toUpperCase();
  return payload;
}

function normalizeCard(card) {
  const accounts = Array.isArray(card.accinfo) ? card.accinfo.filter(object).map(account => ({
    pay_account: account.type,
    name: text(account.name),
    balance: money(account.balance),
    limits: {
      single: money(account.singlelimit),
      daily: money(account.daycostlimit),
      no_password: money(account.nonpwdlimit),
    },
    auto_transfer: {
      flag: Number(account.autotrans_flag ?? 0),
      amount: money(account.autotrans_amt),
      limit: money(account.autotrans_limite),
    },
  })) : [];
  const flag = Number(card.autotrans_flag ?? 0);
  return {
    account: card.account,
    student_id: card.sno,
    name: text(card.name),
    card_type: card.cardtype || card.card_name || '',
    status: Number(card.lostflag) === 1 ? 'lost' : 'active',
    expire_date: card.expdate || null,
    balance: money(card.unsettle_amount),
    electronic_balance: money(card.elec_accamt),
    db_balance: money(card.db_balance),
    auto_transfer: {
      flag,
      mode: AUTO_TRANSFER_MODES[flag] || 'unknown',
      amount: money(card.autotrans_amt),
      limit: money(card.autotrans_limite),
    },
    limits: {
      single: money(card.singlelimit),
      daily: money(card.daycostlimit),
      no_password: money(card.nonpwdlimit),
    },
    accounts,
  };
}

function normalizeBill(record) {
  const direction = record.typeFrom === '1' ? 'income' : record.typeFrom === '2' ? 'expense' : '';
  return {
    time: record.jndatetimeStr || record.effectdateStr || null,
    type: record.turnoverType || record.consumeTypeName || '',
    amount: money(record.tranamt),
    direction,
    description: text(record.resume || record.toMerchant),
    merchant: text(record.toMerchant),
    pay_name: text(record.payName),
    balance: money(record.ebagamt) || money(record.cardBalance),
    card_balance: money(record.cardBalance),
    wallet_balance: money(record.ebagamt),
    order_id: record.orderId || null,
    type_id: record.typeId || null,
    label: text(record.labelName),
    remark: text(record.remark),
  };
}

class EcardClient {
  constructor(request, session) {
    this.request = request;
    this.session = session;
  }

  async requestJson(method, path, { query, body } = {}) {
    const url = new URL(path, BASE_URL);
    if (url.origin !== BASE_URL || url.username || url.password) {
      throw new CommandError('UPSTREAM_DESTINATION', '请求地址不属于 CSU 校园卡服务。');
    }
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
    const headers = new Headers({
      Accept: 'application/json',
      'synjones-auth': `bearer ${this.session.token}`,
    });
    let payload;
    if (body !== undefined) {
      headers.set('Content-Type', 'application/json');
      payload = JSON.stringify(body);
    }
    const response = await this.request(url, { method, headers, body: payload });
    if (response.status === 401 || response.status === 403) {
      await discardBody(response);
      throw authExpired();
    }
    if (!response.ok) {
      await discardBody(response);
      if (response.status === 404) throw new CommandError('NOT_FOUND', '校园卡服务未提供该接口。', { exit: 3, status: 404 });
      if (response.status === 429) throw new CommandError('RATE_LIMITED', '校园卡服务请求过于频繁，请稍后再试。', { status: 429 });
      throw new CommandError('UPSTREAM_ERROR', `校园卡服务返回错误（HTTP ${response.status}）。`, { status: response.status });
    }
    const data = await jsonBody(response);
    if (!object(data)) throw new CommandError('UPSTREAM_RESPONSE', '校园卡服务返回了无法识别的数据。');
    if (data.code === 401 || data.code === 403) throw authExpired();
    if (data.success === false || (data.code !== 200 && data.code !== 0)) {
      throw new CommandError('ECARD_ERROR', text(data.msg) || '校园卡服务返回错误。');
    }
    return data;
  }

  async writeAction(path, body, { okCodes = ['0'], requireSuccess = false } = {}) {
    const payload = await this.requestJson('POST', path, { body });
    const result = object(payload.data);
    if (result && result.retcode !== undefined && result.retcode !== null && result.retcode !== '') {
      const retcode = String(result.retcode);
      if (okCodes.includes(retcode)) return { ok: true, retcode, message: text(result.errmsg) };
      throw new CommandError('ECARD_ACTION_REJECTED', text(result.errmsg) || '校园卡服务拒绝了本次操作。');
    }
    if (requireSuccess && payload.success !== true) {
      throw new CommandError('ECARD_ACTION_REJECTED', text(payload.msg) || '校园卡服务未确认操作结果。');
    }
    return { ok: true, retcode: '0', message: text(payload.msg) };
  }

  async profile() {
    const payload = await this.requestJson('GET', '/berserker-base/user');
    const data = object(payload.data);
    if (!data) throw new CommandError('UPSTREAM_RESPONSE', '校园卡服务未返回个人信息。');
    const name = text(data.name);
    const studentId = text(data.sno || data.account);
    if (!name || !studentId) throw new CommandError('UPSTREAM_RESPONSE', '校园卡服务未返回有效的个人信息。');
    return {
      name,
      student_id: studentId,
      account: text(data.account),
      card_account: text(data.cardAccount),
      identity: text(data.identityName),
      department: text(data.departmentName),
      mobile: text(data.mobile),
      email: text(data.email),
    };
  }

  async config() {
    const payload = await this.requestJson('GET', '/berserker-app/frontInfo', {
      query: { type: 'pc', synAccessSource: 'pc' },
    });
    const data = object(payload.data) || {};
    const parse = value => {
      if (typeof value !== 'string') return object(value) || {};
      try {
        return object(JSON.parse(value)) || {};
      } catch {
        return {};
      }
    };
    return { front_config: parse(data.getFrontConfig), ecard_config: parse(data.getEcardConfig) };
  }

  async cards() {
    const payload = await this.requestJson('GET', '/berserker-app/ykt/tsm/getCampusCards');
    const data = object(payload.data) || {};
    const list = Array.isArray(data.card) ? data.card.filter(object) : [];
    return { cards: list.map(normalizeCard) };
  }

  async turnoverTypes() {
    const payload = await this.requestJson('GET', '/berserker-search/search/turnoverType');
    const list = Array.isArray(payload.data) ? payload.data.filter(object) : [];
    return { types: list.map(item => ({ id: item.id, name: text(item.name), name_en: text(item.nameEn), icon: text(item.icon) })) };
  }

  async bills({ type, from, to, info, size = 20, current = 1 } = {}) {
    const payload = await this.requestJson('GET', '/berserker-search/search/personal/turnover', {
      query: { size, current, type, timeFrom: from, timeTo: to, info },
    });
    const data = object(payload.data) || {};
    const records = Array.isArray(data.records) ? data.records.filter(object) : [];
    return {
      total: Number(data.total ?? records.length),
      size: Number(data.size ?? size),
      current: Number(data.current ?? current),
      pages: Number(data.pages ?? 1),
      records: records.map(normalizeBill),
    };
  }

  async stats({ from, to } = {}) {
    const query = { timeFrom: from, timeTo: to };
    const [countPayload, expensePayload, incomePayload] = await Promise.all([
      this.requestJson('GET', '/berserker-search/statistics/turnover/count', { query }),
      this.requestJson('GET', '/berserker-search/statistics/turnover', { query: { ...query, type: 2 } }),
      this.requestJson('GET', '/berserker-search/statistics/turnover', { query: { ...query, type: 1 } }),
    ]);
    const count = object(countPayload.data) || {};
    const categories = list => (Array.isArray(list) ? list.filter(object) : []).map(item => ({
      name: text(item.turnoverType || item.nameEn),
      amount: money(item.amount),
      type_id: item.typeId || null,
      name_en: text(item.nameEn),
    }));
    return {
      from: from || null,
      to: to || null,
      income: money(count.income),
      expenses: money(count.expenses),
      expense_categories: categories(expensePayload.data),
      income_categories: categories(incomePayload.data),
    };
  }

  async daily({ month, type = 2 } = {}) {
    const payload = await this.requestJson('GET', '/berserker-search/statistics/turnover/sum/user', {
      query: { dateStr: month, dateType: 'month', statisticsDateStr: 'day', type },
    });
    const data = object(payload.data) || {};
    const days = Object.entries(data)
      .map(([date, value]) => ({ date, amount: money(value) }))
      .sort((left, right) => left.date.localeCompare(right.date));
    const total = days.reduce((sum, day) => sum + (day.amount || 0), 0);
    return { month, type, total: Math.round(total * 100) / 100, days };
  }

  async transferAccounts() {
    const payload = await this.requestJson('GET', '/berserker-app/ykt/tsm/queryCardByTransfer');
    const list = Array.isArray(payload.data) ? payload.data.filter(object) : [];
    return {
      accounts: list.map(item => {
        const card = item.code === 'CARD';
        const balanceCents = card
          ? Number(item.db_balance || 0) + Number(item.unsettle_amount || 0)
          : Number(item.elec_accamt ?? item.accinfo_balance ?? 0);
        return {
          code: item.code,
          account: item.account,
          pay_account: item.payacc,
          name: text(item.name) || (card ? '卡账户' : '电子账户'),
          balance: Math.round(balanceCents) / 100,
          lost: Number(item.lostflag) === 1,
          can_transfer_out: item.canTransferOut === '1',
        };
      }),
    };
  }

  async refunds({ size = 20, current = 1 } = {}) {
    const payload = await this.requestJson('GET', '/berserker-app/refundOrder/getMyOrderOfPage', {
      query: { size, current },
    });
    const data = object(payload.data) || {};
    const records = Array.isArray(data.records) ? data.records.filter(object) : [];
    return {
      total: Number(data.total ?? records.length),
      size: Number(data.size ?? size),
      current: Number(data.current ?? current),
      pages: Number(data.pages ?? 1),
      records,
    };
  }

  async refundConfig() {
    const payload = await this.requestJson('GET', '/berserker-app/refundOrder/getTrjnRefuncConfig');
    return object(payload.data) || {};
  }

  async labels() {
    const payload = await this.requestJson('GET', '/berserker-search/label');
    const list = Array.isArray(payload.data) ? payload.data.filter(object) : [];
    return { labels: list.map(item => ({ id: item.id, name: text(item.name), remark: text(item.remark) })) };
  }

  async rechargeAccounts() {
    const payload = await this.requestJson('GET', '/berserker-app/ykt/tsm/queryCard', {
      query: { scene: 'recharge' },
    });
    const data = object(payload.data) || {};
    const cards = Array.isArray(data.card) ? data.card.filter(object) : [];
    const accounts = [];
    for (const card of cards) {
      const lost = Number(card.lostflag) === 1;
      if (card.account) {
        accounts.push({
          target: card.account,
          account: card.account,
          name: '校园卡账户',
          balance: money(Number(card.db_balance || 0) + Number(card.unsettle_amount || 0)),
          lost,
        });
      }
      for (const info of Array.isArray(card.accinfo) ? card.accinfo.filter(object) : []) {
        if (!info.type) continue;
        accounts.push({
          target: info.type,
          account: card.account,
          name: text(info.name) || '电子账户',
          balance: money(info.balance),
          lost,
        });
      }
    }
    accounts.sort((left, right) => Number(left.lost) - Number(right.lost));
    return { accounts };
  }

  async feeitem(feeitemid) {
    const payload = await this.requestJson('GET', '/charge/feeitem/singleFeeitem', {
      query: { feeitemid },
    });
    const item = object(payload.feeitem);
    if (!item) throw new CommandError('UPSTREAM_RESPONSE', '校园卡充值项目配置缺失。');
    return {
      feeitemid: item.feeitemid,
      name: text(item.name),
      min_amount: item.retain_money === null || item.retain_money === undefined ? null : Number(item.retain_money),
      max_amount: item.maxmoney === null || item.maxmoney === undefined ? null : Number(item.maxmoney),
      layout: text(item.layout),
    };
  }

  async createRechargeOrder({ amount: rechargeAmount, target, feeitemid }) {
    const fields = signedPlatformFields({
      feeitemid: String(feeitemid),
      appid: RECHARGE_APP_ID,
      tranamt: rechargeAmount,
      source: 'pc',
      'synjones-auth': `bearer ${this.session.token}`,
      yktcard: String(target),
      synAccessSource: '',
    });
    const url = new URL('/charge/order/thirdOrder', BASE_URL);
    const headers = new Headers({
      Accept: 'text/html,application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'synjones-auth': `bearer ${this.session.token}`,
    });
    const response = await this.request(url, {
      method: 'POST', headers, body: new URLSearchParams(fields).toString(),
    });
    if (response.status === 401 || response.status === 403) {
      await discardBody(response);
      throw authExpired();
    }
    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get('location');
      await discardBody(response);
      if (!location) throw new CommandError('UPSTREAM_RESPONSE', '校园卡充值下单未返回支付地址。');
      let next;
      try {
        next = new URL(location, url);
      } catch {
        throw new CommandError('UPSTREAM_RESPONSE', '校园卡充值下单返回了无法识别的支付地址。');
      }
      if (next.origin !== BASE_URL || next.username || next.password) {
        throw new CommandError('UPSTREAM_REDIRECT_BLOCKED', '校园卡充值下单跳转到非预期地址，已停止。');
      }
      const orderId = next.searchParams.get('orderid') || next.searchParams.get('orderId') || null;
      return { order_id: orderId, payment_url: next.href };
    }
    const type = (response.headers.get('content-type') || '').toLowerCase();
    if (response.ok && type.includes('json')) {
      const payload = await response.json().catch(() => null);
      if (payload && payload.code !== undefined && payload.code !== 200 && payload.code !== 0) {
        throw new CommandError('ECARD_ERROR', text(payload.msg) || '校园卡充值下单失败。');
      }
      const data = object(payload?.data) || {};
      const paymentUrl = data.payUrl || data.url || data.redirect_url || payload?.url || null;
      if (paymentUrl) {
        return { order_id: data.orderid || data.orderId || null, payment_url: String(paymentUrl) };
      }
    } else {
      await discardBody(response);
    }
    if (!response.ok) {
      throw new CommandError('UPSTREAM_ERROR', `校园卡充值下单失败（HTTP ${response.status}）。`, { status: response.status });
    }
    throw new CommandError('UPSTREAM_RESPONSE', '校园卡充值下单返回了未预期的响应，请在官方平台核对订单。');
  }

  async payInfo(orderId) {
    const payload = await this.requestJson('GET', '/charge/pay/getpayinfo', { query: { orderid: orderId } });
    const order = object(payload.order) || {};
    const list = Array.isArray(payload.payList) ? payload.payList.filter(object) : [];
    const numberOrNull = value => value === null || value === undefined || value === '' ? null : Number(value);
    return {
      order: {
        order_id: order.orderid || String(orderId),
        amount: numberOrNull(order.tranamt),
        feeitem_id: order.feeitemid ?? null,
        account: order.third_party || null,
        expires_at: order.payexpdate || null,
      },
      methods: list.map(item => ({
        pay_id: item.payid ?? null,
        code: text(item.code),
        name: text(item.name),
      })),
    };
  }

  async startPayment({ orderId, method }) {
    const fields = signedPlatformFields({
      paytypeid: method.pay_id,
      paytype: method.code,
      paystep: 2,
      orderid: String(orderId),
      redirect_url: `${BASE_URL}/payment-pc/result`,
    });
    const url = new URL('/blade-pay/pay', BASE_URL);
    const headers = new Headers({
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'synjones-auth': `bearer ${this.session.token}`,
      synAccessSource: 'pc',
    });
    const response = await this.request(url, {
      method: 'POST', headers, body: new URLSearchParams(fields).toString(),
    });
    if (response.status === 401 || response.status === 403) {
      await discardBody(response);
      throw authExpired();
    }
    if (!response.ok) {
      await discardBody(response);
      throw new CommandError('UPSTREAM_ERROR', `校园卡支付接口返回错误（HTTP ${response.status}）。`, { status: response.status });
    }
    const payload = await jsonBody(response);
    if (!object(payload)) throw new CommandError('UPSTREAM_RESPONSE', '校园卡支付接口返回了无法识别的数据。');
    if (payload.code === 401 || payload.code === 403) throw authExpired();
    if (payload.code !== 200 && payload.code !== 0) {
      throw new CommandError('ECARD_PAYMENT_ERROR', text(payload.msg) || '校园卡支付接口拒绝了本次请求。');
    }
    const data = object(payload.data) || {};
    return {
      qr_code_url: data.qrCodeUrl || data.qrCode || null,
      web_url: data.webUrl || data.qrFormUrl || null,
      has_form: Boolean(data.paysubmit),
    };
  }

  async orders() {
    const payload = await this.requestJson('GET', '/charge/order/personal_data');
    const list = Array.isArray(payload.orderList) ? payload.orderList.filter(object) : [];
    const numberOrNull = value => value === null || value === undefined || value === '' ? null : Number(value);
    return {
      orders: list.map(order => ({
        order_id: order.orderid || null,
        amount: numberOrNull(order.tranamt),
        paid_amount: numberOrNull(order.actulamt),
        status: numberOrNull(order.status),
        created_at: order.commitdate || null,
        paid_at: order.successdate || null,
        expires_at: order.payexpdate || null,
        pay_id: order.payid ?? null,
        card: order.third_party || null,
        source: order.source || null,
      })),
    };
  }

  async cancelOrder({ orderId }) {
    if (!/^[1-9]\d*$/.test(String(orderId))) throw invalid('订单号必须是正整数。');
    const payload = await this.requestJson('POST', '/charge/order/deleteOrder', {
      body: { orderid: String(orderId), synAccessSource: 'pc' },
    });
    return { ok: true, message: text(payload.msg) || '订单已取消。' };
  }

  async keyboard() {
    const payload = await this.requestJson('GET', '/berserker-secure/keyboard', {
      query: { type: 'Number', order: 1 },
    });
    return decodeKeyboard(payload.data);
  }

  async encodeQueryPassword(password) {
    return encodePassword(password, await this.keyboard());
  }

  async lostCard({ account, password }) {
    const body = { account };
    if (password) {
      body.pwd = await this.encodeQueryPassword(password);
      body.pwdType = 1;
    }
    return this.writeAction('/berserker-app/ykt/tsm/lostCard', body, { okCodes: ['0', '60007'] });
  }

  async unlostCard({ account, password }) {
    const body = { account };
    if (password) {
      body.pwd = await this.encodeQueryPassword(password);
      body.pwdType = 1;
    }
    return this.writeAction('/berserker-app/ykt/tsm/unlostCard', body, { okCodes: ['0', '60008'] });
  }

  async setAutoTransfer({ account, flag, amount: transferAmount, limit }) {
    if (![0, 1, 2].includes(flag)) throw invalid('自动转账模式只能是 0（关闭）、1（固定金额）或 2（限额）。');
    const body = { account, autotransFlag: flag };
    if (flag === 1) body.autotransAmt = cents(transferAmount);
    if (flag === 2) {
      body.autotransAmt = cents(transferAmount);
      body.autotransLimite = cents(limit);
    }
    return this.writeAction('/berserker-app/ykt/tsm/modifyAcc', body);
  }

  async setLimits({ accountType, daily, single, noPassword }) {
    const parts = String(accountType || '').split('-');
    const account = parts[0];
    const acctype = parts.slice(1).join('-');
    if (!account || !acctype) throw invalid('账户类型格式应为 <卡号>-<账户后缀>，例如 900001-000。');
    return this.writeAction('/berserker-app/ykt/tsm/payLimiteModify', {
      account,
      acctype,
      daycostlimit: cents(daily),
      nonpwdlimit: cents(noPassword),
      singlelimit: cents(single),
    });
  }

  async cardTransfer({ srcAccount, srcPayAccount, dstAccount, dstPayAccount, amount: transferAmount, password }) {
    const body = {
      dstCardAccount: dstAccount,
      srcCardAccount: srcAccount,
      tranamt: amount(transferAmount, '转账金额'),
      src_acctype: srcPayAccount,
      dst_acctype: dstPayAccount,
    };
    if (password) {
      body.pwd = mapPassword(password, await this.keyboard());
      body.pwdType = 0;
    }
    return this.writeAction('/berserker-app/ykt/tsm/cardTransfer', body, { okCodes: ['0'] });
  }

  async modifyPassword({ account, oldPassword, newPassword }) {
    const oldKeyboard = await this.keyboard();
    const newKeyboard = await this.keyboard();
    const renewKeyboard = await this.keyboard();
    return this.writeAction('/berserker-app/ykt/tsm/modifyPwd', {
      account,
      oldpw: encodePassword(oldPassword, oldKeyboard),
      newpw: encodePassword(newPassword, newKeyboard),
      renewpw: encodePassword(newPassword, renewKeyboard),
    });
  }

  async sendFindPasswordCode({ account }) {
    const payload = await this.requestJson('POST', '/berserker-app/ykt/tsm/sendfindPwdVer', { body: { account } });
    const data = object(payload.data);
    return { account, verification_id: data?.account || data?.id || null, message: text(payload.msg) };
  }

  async resetPassword({ account, newPassword, code, verificationId }) {
    const newKeyboard = await this.keyboard();
    const renewKeyboard = await this.keyboard();
    return this.writeAction('/berserker-app/ykt/tsm/findPwd', {
      account,
      newpw: encodePassword(newPassword, newKeyboard),
      renewpw: encodePassword(newPassword, renewKeyboard),
      vercode: String(code),
      id: verificationId,
    });
  }

  async refund({ orderId, amount: refundAmount, reason, explain }) {
    if (!/^[1-9]\d*$/.test(String(orderId))) throw invalid('订单号必须是正整数。');
    const yuan = amount(refundAmount, '退款金额');
    if (yuan <= 0) throw invalid('退款金额必须大于 0。');
    return this.writeAction('/berserker-app/refundOrder/refundTrjn', {
      orderId: String(orderId),
      tranamt: (Math.round(yuan * 100)).toFixed(2),
      applyReason: String(reason),
      applyExplain: String(explain),
    }, { requireSuccess: true });
  }

  async addLabel({ orderId, name, labelId, remark }) {
    const body = { orderId: String(orderId) };
    if (name) body.name = String(name);
    if (labelId !== undefined && labelId !== null && labelId !== '') body.turnoverLabelId = Number(labelId);
    body.remark = String(remark ?? '');
    return this.writeAction('/berserker-search/label/add', body);
  }

  async removeLabel({ id }) {
    return this.writeAction('/berserker-search/label/remove', { id: Number(id) });
  }

  async logoutRemote() {
    try {
      await this.requestJson('POST', '/berserker-base/login/logout');
    } catch (error) {
      if (error instanceof CommandError && error.code === 'AUTH_EXPIRED') return;
      throw error;
    }
  }
}

module.exports = {
  EcardClient, authExpired, cents, money, normalizeBill, normalizeCard, signedPlatformFields,
};
