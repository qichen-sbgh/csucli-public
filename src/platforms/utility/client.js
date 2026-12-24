'use strict';

const { CommandError, object } = require('../../core/errors');
const { discardBody, jsonBody } = require('../../core/http');
const { BASE_URL } = require('./session');

const API_BASE = `${BASE_URL}/usc_service`;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function cleanText(value) {
  return String(value ?? '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function authExpired() {
  return new CommandError('AUTH_EXPIRED', '水电平台会话已失效，请运行 csucli utility login。', { exit: 4 });
}

function paymentMethod(value) {
  const code = Number(value);
  if (code === 11) return '微信';
  if (code === 12) return '支付宝';
  const text = cleanText(value);
  return text || null;
}

function normalizeRoom(room) {
  const campus = cleanText(room.campusName);
  const building = cleanText(room.buildingName);
  const floor = cleanText(room.floorNum);
  const roomNo = cleanText(room.roomNo);
  const roomName = cleanText(room.roomName);
  const address = [campus, building, floor ? `${floor}楼` : '', roomNo].filter(Boolean).join(' ');
  return {
    room_id: cleanText(room.roomId),
    campus: campus || null,
    building: building || null,
    floor: floor || null,
    room_no: roomNo || null,
    room_name: roomName || null,
    address: address || roomName || cleanText(room.roomId),
    ele_balance: numberOrNull(room.eleBalance),
    water_balance: numberOrNull(room.waterBalance),
    ele_price: numberOrNull(room.eleAmount),
    water_price: numberOrNull(room.waeAmount),
    ele_daily: numberOrNull(room.eleDaily),
    water_daily: numberOrNull(room.waterDaily),
    ele_last_time: cleanText(room.eleLastTime) || null,
    water_last_time: cleanText(room.waterLastTime) || null,
    rechargeable: Number(room.queryCount) > 0,
  };
}

function normalizeRecordTime(value) {
  const text = cleanText(value);
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  return text;
}

function normalizeElectricityRecord(record) {
  return {
    order_no: cleanText(record.tradeOrderNo || record.orderNo || record.orderId) || null,
    amount: numberOrNull(record.payAmount ?? record.orderAmount),
    method: paymentMethod(record.payMethodDetail),
    paid_at: cleanText(record.payTime) || null,
    account_address: cleanText(record.accountAddress) || null,
  };
}

function normalizeHotWaterRecord(record) {
  return {
    order_no: cleanText(record.tradeOrderNo || record.orderNo || record.orderId) || null,
    amount: numberOrNull(record.payAmount ?? record.orderAmount),
    method: paymentMethod(record.payMethodDetail),
    paid_at: cleanText(record.payTime) || null,
  };
}

function normalizeHotWaterUsage(record) {
  return {
    time: cleanText(record.updatedTime) || null,
    usage_liters: numberOrNull(record.energyUsage),
    price: numberOrNull(record.price),
    amount: numberOrNull(record.trueAmount),
    balance_after: numberOrNull(record.afterAmount),
  };
}

function extractPaymentUrl(value) {
  const candidates = [];
  if (typeof value === 'string') candidates.push(value);
  else if (object(value)) {
    for (const key of ['url', 'payUrl', 'pay_url', 'cashierUrl', 'cashier_url', 'redirectUrl']) {
      if (typeof value[key] === 'string') candidates.push(value[key]);
    }
  }
  for (const candidate of candidates) {
    const text = candidate.trim();
    if (!text) continue;
    try {
      const parsed = new URL(text);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
    } catch {}
  }
  return null;
}

class UtilityClient {
  constructor(request, session) {
    this.request = request;
    this.session = session;
  }

  headers(extra = {}) {
    return new Headers({
      Accept: 'application/json',
      Authorization: `Bearer ${this.session.token}`,
      ...extra,
    });
  }

  async requestJson(path, { method = 'GET', query, body } = {}) {
    const url = new URL(`${API_BASE}${path}`);
    if (url.origin !== BASE_URL || url.username || url.password) {
      throw new CommandError('UPSTREAM_DESTINATION', '请求地址不属于中南大学水电平台。');
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
      }
    }
    const headers = this.headers();
    let requestBody;
    if (body !== undefined) {
      headers.set('Content-Type', 'application/json; charset=UTF-8');
      requestBody = JSON.stringify(body);
    }
    const response = await this.request(url, { method, headers, body: requestBody });
    if (REDIRECTS.has(response.status)) {
      await discardBody(response);
      throw authExpired();
    }
    if (response.status === 401 || response.status === 403) {
      await discardBody(response);
      throw authExpired();
    }
    if (response.status === 429) {
      await discardBody(response);
      throw new CommandError('RATE_LIMITED', '水电平台请求过于频繁，请稍后再试。', { status: 429 });
    }
    if (!response.ok) {
      await discardBody(response);
      throw new CommandError('UPSTREAM_ERROR', `水电平台返回错误（HTTP ${response.status}）。`, { status: response.status });
    }
    const payload = await jsonBody(response);
    if (!object(payload)) throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的数据。');
    const code = Number(payload.code);
    if (code === 401) throw authExpired();
    if (code !== 200) {
      throw new CommandError('UTILITY_ERROR', cleanText(payload.msg) || '水电平台未接受请求。');
    }
    return payload;
  }

  async getInfo() {
    const payload = await this.requestJson('/getInfo');
    const user = object(payload.user) || object(payload.data);
    const userId = user && cleanText(user.userId);
    if (!userId) throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的用户信息。');
    return { user_id: userId };
  }

  async rooms() {
    const payload = await this.requestJson('/base/roomUser/selectRoomListByUserId', {
      query: { userId: this.session.user_id },
    });
    if (!Array.isArray(payload.data)) {
      throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的房间列表。');
    }
    return payload.data.filter(object).map(normalizeRoom);
  }

  async hotWaterAccount() {
    const payload = await this.requestJson('/water/order/getWaterUserInfo');
    const data = payload.data;
    if (data === null || data === undefined || (Array.isArray(data) && data.length === 0)) return null;
    if (!object(data)) throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的热水账户。');
    return {
      balance: numberOrNull(data.balance),
      price: numberOrNull(data.hotWaterPrice),
      user_type: cleanText(data.userTypeName) || null,
    };
  }

  async usage({ roomId, from, to }) {
    const payload = await this.requestJson('/base/record/querySumUsageByTime', {
      query: {
        startTimeStr: from.replaceAll('-', ''),
        endTimeStr: to.replaceAll('-', ''),
        buildId: roomId,
      },
    });
    const data = payload.data;
    if (data === null || data === undefined) {
      return {
        electricity: { usage: null, amount: null },
        water: { usage: null, amount: null },
        daily: [],
      };
    }
    if (!object(data)) throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的用量数据。');
    const daily = (Array.isArray(data.list) ? data.list : []).filter(object).map(record => {
      const rawMeterType = record.meterType;
      const meterTypeName = cleanText(record.meterTypeName) || (
        rawMeterType === null || rawMeterType === undefined || rawMeterType === ''
          ? null
          : Number(rawMeterType) === 0
            ? '电表'
            : Number(rawMeterType) === 1 ? '水表' : null
      );
      return {
        date: normalizeRecordTime(record.createdTime || record.startTimeStr),
        meter_type: meterTypeName,
        usage: numberOrNull(record.energyUsage),
        amount: numberOrNull(record.trueAmount),
        reading: numberOrNull(record.reading),
        last_reading: numberOrNull(record.lastReading),
      };
    }).filter(row => row.date || row.usage !== null);
    daily.sort((left, right) => String(right.date || '').localeCompare(String(left.date || '')));
    return {
      electricity: {
        usage: numberOrNull(data.eleSumUsage),
        amount: numberOrNull(data.eleSumAmount),
      },
      water: {
        usage: numberOrNull(data.waterSumUsage),
        amount: numberOrNull(data.waterAmount),
      },
      daily,
    };
  }

  async electricityRecords({ roomId, from, to, page = 1, size = 20 }) {
    const pagePayload = await this.requestJson('/base/order/page', {
      query: {
        buildId: roomId,
        startTimeStr: from,
        endTimeStr: to,
        current: page,
        size,
        orderType: 0,
        payMethod: 1,
        payStatus: 2,
      },
    });
    const pageData = pagePayload.data;
    if (!object(pageData) || !Array.isArray(pageData.records)) {
      throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的电费缴费记录。');
    }
    return {
      total: numberOrNull(pageData.total) ?? pageData.records.length,
      records: pageData.records.filter(object).map(normalizeElectricityRecord),
    };
  }

  async hotWaterRecords({ from, to, page = 1, size = 20 }) {
    const payload = await this.requestJson('/water/order/getPage', {
      query: {
        current: page,
        size,
        startTimeStr: from,
        endTimeStr: to,
        userId: this.session.user_id,
      },
    });
    const data = object(payload.data);
    const pageData = data && object(data.page);
    if (!pageData || !Array.isArray(pageData.records)) {
      throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的热水充值记录。');
    }
    return {
      total: numberOrNull(pageData.total) ?? pageData.records.length,
      amount: numberOrNull(data.amount),
      records: pageData.records.filter(object).map(normalizeHotWaterRecord),
    };
  }

  async hotWaterUsageRecords({ from, to, page = 1, size = 20 }) {
    const payload = await this.requestJson('/water/energyRecord/getPage', {
      query: {
        current: page,
        size,
        startTimeStr: from,
        endTimeStr: to,
        userId: this.session.user_id,
      },
    });
    const data = object(payload.data);
    const pageData = data && object(data.recordPage);
    if (!pageData || !Array.isArray(pageData.records)) {
      throw new CommandError('UPSTREAM_RESPONSE', '水电平台未返回预期的热水消费记录。');
    }
    return {
      total: numberOrNull(pageData.total) ?? pageData.records.length,
      amount: numberOrNull(data.amount),
      usage_liters: numberOrNull(data.daily),
      records: pageData.records.filter(object).map(normalizeHotWaterUsage),
    };
  }

  async createRechargeOrder({ roomId, amount }) {
    const payload = await this.requestJson('/openApi/QglPay/createSYTPayOrder', {
      method: 'POST',
      body: {
        userId: this.session.user_id,
        buildId: roomId,
        orderType: 0,
        payMethod: 1,
        accountOrderType: '0',
        orderAmount: amount,
      },
    });
    return { payment_url: extractPaymentUrl(payload.data) };
  }
}

module.exports = {
  UtilityClient,
  cleanText,
  extractPaymentUrl,
  normalizeRoom,
  numberOrNull,
};
