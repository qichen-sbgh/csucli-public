'use strict';

const { createCipheriv } = require('node:crypto');
const { CommandError, object } = require('../../core/errors');
const { discardBody, jsonBody } = require('../../core/http');
const { LIBZW_BASE } = require('./session');

const AES_IV = 'ZZWBKJ_ZHIHUAWEI';

function authExpired() {
  return new CommandError('AUTH_EXPIRED', '图书馆座位预约会话已失效，请运行 csucli library login 重新登录。', { exit: 4 });
}

function aesKey(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  return day + day.split('').reverse().join('');
}

function encryptPayload(value, date = new Date()) {
  const cipher = createCipheriv('aes-128-cbc', Buffer.from(aesKey(date), 'utf8'), Buffer.from(AES_IV, 'utf8'));
  return Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]).toString('base64');
}

function text(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeArea(area) {
  return {
    id: String(area.id ?? ''),
    name: text(area.name),
    name_merge: text(area.nameMerge || [area.premisesName, area.storeyName, area.name].filter(Boolean).join('-')),
    library_id: area.topId !== undefined && area.topId !== null ? String(area.topId) : null,
    floor_id: area.parentId !== undefined && area.parentId !== null ? String(area.parentId) : null,
    library: text(area.premisesName),
    floor: text(area.storeyName),
    type_name: text(area.typeName),
    free: Number(area.free_num ?? 0),
    total: Number(area.total_num ?? 0),
  };
}

function normalizeSeat(seat) {
  return {
    id: String(seat.id ?? ''),
    no: text(seat.no || seat.name),
    area_id: String(seat.area ?? ''),
    status: Number(seat.status),
    status_name: text(seat.status_name),
    category: seat.category ?? null,
  };
}

function normalizeReservation(record) {
  return {
    id: String(record.id ?? ''),
    status: Number(record.status),
    status_name: text(record.status_name),
    seat_no: text(record.no || record.name),
    area: text(record.nameMerge),
    start_at: record.beginTime || null,
    end_at: record.endTime || null,
    sign_in_at: record.signInTime || null,
    sign_out_at: record.signOutTime || null,
    signed_in: Boolean(record.signInTime),
    type: record.type ?? null,
  };
}

class LibzwClient {
  constructor(request, token) {
    this.request = request;
    this.token = token;
  }

  headers() {
    return new Headers({
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      authorization: `bearer${this.token}`,
    });
  }

  async call(path, body = {}, { okCodes = [0] } = {}) {
    const url = new URL(path, LIBZW_BASE);
    const response = await this.request(url, {
      method: 'POST', headers: this.headers(), body: JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403) {
      await discardBody(response);
      throw authExpired();
    }
    if (!response.ok) {
      await discardBody(response);
      if (response.status === 404) throw new CommandError('NOT_FOUND', '图书馆座位系统未提供该接口。', { exit: 3, status: 404 });
      if (response.status === 429) throw new CommandError('RATE_LIMITED', '图书馆座位系统请求过于频繁，请稍后再试。', { status: 429 });
      throw new CommandError('UPSTREAM_ERROR', `图书馆座位系统返回错误（HTTP ${response.status}）。`, { status: response.status });
    }
    const payload = await jsonBody(response);
    if (!object(payload)) throw new CommandError('UPSTREAM_RESPONSE', '图书馆座位系统返回了无法识别的数据。');
    if (payload.code === 10001 || payload.code === 401) throw authExpired();
    if (!okCodes.includes(Number(payload.code))) {
      throw new CommandError('LIBRARY_ERROR', text(payload.message || payload.msg) || '图书馆座位系统拒绝了本次请求。');
    }
    return payload;
  }

  async my() {
    const payload = await this.call('/v4/member/my');
    const data = object(payload.data);
    if (!data) throw new CommandError('UPSTREAM_RESPONSE', '图书馆座位系统未返回个人信息。');
    return { name: text(data.name), student_id: text(data.id), card: text(data.card), role: text(data.roleName), department: text(data.deptName) };
  }

  async libraries({ date } = {}) {
    const payload = await this.call('/v4/space/pcTopFor', { day: date });
    const data = object(payload.data) || {};
    const list = Array.isArray(data.list) ? data.list.filter(object) : [];
    return {
      dates: Array.isArray(data.date) ? data.date : [],
      libraries: list.map(item => ({
        id: String(item.id ?? ''),
        name: text(item.name),
        free: Number(item.free_num ?? 0),
        total: Number(item.total_num ?? 0),
      })),
    };
  }

  async filterOptions() {
    const payload = await this.call('/v4/space/index');
    const data = object(payload.data) || {};
    return {
      libraries: (Array.isArray(data.premises) ? data.premises.filter(object) : []).map(item => ({ id: String(item.id ?? ''), name: text(item.name) })),
      categories: (Array.isArray(data.category) ? data.category.filter(object) : []).map(item => ({ id: String(item.id ?? ''), name: text(item.name) })),
      dates: Array.isArray(data.date) ? data.date : [],
    };
  }

  async areas({ libraryId, date, startTime, endTime } = {}) {
    const body = { premisesIds: [String(libraryId)], date };
    if (startTime && endTime) {
      body.start_time = startTime;
      body.end_time = endTime;
    }
    const payload = await this.call('/v4/space/pick', body);
    const data = object(payload.data) || {};
    const list = Array.isArray(data.area) ? data.area.filter(object) : [];
    return {
      library: (Array.isArray(data.premises) ? data.premises.filter(object) : []).map(item => ({ id: String(item.id ?? ''), name: text(item.name) }))[0] || null,
      areas: list.map(normalizeArea),
    };
  }

  async areaInfo(areaId) {
    const payload = await this.call('/v4/Space/map', { id: String(areaId) });
    const data = object(payload.data) || {};
    const dateList = Array.isArray(data.date?.list) ? data.date.list.filter(object) : [];
    return {
      id: String(areaId),
      name: text(data.name),
      name_merge: text(data.name_merge),
      library: text(data.premise_name),
      floor: text(data.storey_name),
      type: String(data.type ?? '1'),
      type_name: text(data.type_name),
      reserve_type: String(data.date?.reserveType ?? '1'),
      dates: dateList.map(day => ({
        day: day.day,
        book_start: day.book_start,
        book_end: day.book_end,
        book_close: day.book_close,
        times: (Array.isArray(day.times) ? day.times.filter(object) : []).map(time => ({
          id: String(time.id ?? ''),
          start: time.start,
          end: time.end,
          status: Number(time.status ?? 0),
        })),
      })),
    };
  }

  async seats({ areaId, date, startTime, endTime, begdate, enddate, labelIds } = {}) {
    const payload = await this.call('/v4/Space/seat', {
      id: String(areaId),
      day: date || '',
      label_id: labelIds || [],
      start_time: startTime || '',
      end_time: endTime || '',
      begdate: begdate || '',
      enddate: enddate || '',
    });
    const data = object(payload.data) || {};
    const list = Array.isArray(data.list) ? data.list.filter(object) : [];
    return {
      total: Number(data.total_num ?? list.length),
      free: Number(data.free_num ?? 0),
      seats: list.map(normalizeSeat),
    };
  }

  async checkSeat({ seatId, day }) {
    const payload = await this.call('/v4/space/check', { aesjson: encryptPayload({ id: String(seatId), day }) });
    return Array.isArray(payload.data) ? payload.data.filter(object) : [];
  }

  async reservations({ type = '1', page = 1, limit = 10 } = {}) {
    const payload = await this.call('/v4/member/seat', { type: String(type), page, limit });
    const data = object(payload.data) || {};
    const list = Array.isArray(data.data) ? data.data.filter(object) : [];
    return {
      total: Number(data.total ?? list.length),
      page: Number(data.current_page ?? page),
      pages: Number(data.last_page ?? 1),
      per_page: Number(data.per_page ?? limit),
      reservations: list.map(normalizeReservation),
    };
  }

  async violations({ type = '1' } = {}) {
    const payload = await this.call('/v4/member/seatRenege', { type: String(type) });
    const data = object(payload.data) || {};
    const list = Array.isArray(data.data) ? data.data.filter(object) : [];
    return {
      total: Number(data.total ?? list.length),
      violations: list.map(item => ({
        id: item.id !== undefined && item.id !== null ? String(item.id) : null,
        type: text(item.type),
        time: item.renegeTime || item.createTime || null,
        status_name: text(item.status_name || item.type_name || item.reason),
        seat_no: text(item.no || item.name),
        area: text(item.nameMerge),
      })),
    };
  }

  async studyPeriods(areaId) {
    const payload = await this.call('/v4/member/checkStudyOpenTime', { area: String(areaId) });
    return Array.isArray(payload.data) ? payload.data.filter(object) : [];
  }

  async reserveSeat({ areaId, seatId, date, segment }) {
    const info = await this.areaInfo(areaId);
    if (info.type === '1') {
      const dayInfo = info.dates.find(item => item.day === date);
      if (!dayInfo) throw new CommandError('INVALID_INPUT', `${info.name_merge || info.name} 在 ${date} 不可预约。`, { exit: 2 });
      const chosen = segment ?? dayInfo.times.find(item => item.status === 1)?.id ?? dayInfo.times[0]?.id;
      if (!chosen) throw new CommandError('INVALID_INPUT', `${info.name_merge || info.name} 在 ${date} 没有可用的时间段。`, { exit: 2 });
      const payload = await this.call('/v4/space/confirm', {
        aesjson: encryptPayload({ seat_id: String(seatId), segment: String(chosen), day: date, start_time: '', end_time: '' }),
      });
      return { type: 'normal', segment: String(chosen), message: text(payload.message) };
    }
    const periods = await this.studyPeriods(areaId);
    const period = periods.find(item => {
      const start = text(item.startDay);
      const end = text(item.endDay);
      return start && end && date >= start && date <= end;
    });
    if (!period) throw new CommandError('INVALID_INPUT', `${info.name_merge || info.name} 在 ${date} 不在开放预约期内。`, { exit: 2 });
    const payload = await this.call('/v4/space/studyConfirm', {
      aesjson: encryptPayload({ seat_id: String(seatId), begdate: text(period.startDay), enddate: text(period.endDay) }),
    });
    return { type: 'study', start_date: text(period.startDay), end_date: text(period.endDay), message: text(payload.message) };
  }

  async cancelReservation({ recordId, study }) {
    const payload = await this.call(study ? '/v4/space/studyCancel' : '/v4/space/cancel', { id: String(recordId) }, { okCodes: [0, 287] });
    return { message: text(payload.message) };
  }

  async signIn({ recordId, study }) {
    const body = study ? { seat_id: String(recordId), points: {} } : { id: String(recordId), points: {} };
    const payload = await this.call(study ? '/v4/space/studySign' : '/v4/space/signin', { aesjson: encryptPayload(body) });
    return { message: text(payload.message) };
  }

  async leave({ recordId }) {
    const payload = await this.call('/v4/space/leave', { aesjson: encryptPayload({ id: String(recordId), points: {} }) });
    return { message: text(payload.message) };
  }

  async checkout({ recordId }) {
    const payload = await this.call('/v4/space/checkout', { aesjson: encryptPayload({ id: String(recordId), points: {} }) });
    return { message: text(payload.message) };
  }
}

module.exports = { LibzwClient, authExpired, encryptPayload };
