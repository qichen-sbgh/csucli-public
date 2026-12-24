'use strict';

const { CommandError, object } = require('../../core/errors');
const { discardBody, jsonBody } = require('../../core/http');
const { OPAC_BASE } = require('./session');

const SEARCH_FIELDS = {
  keyword: '01',
  title: '02',
  author: '03',
  isbn: '04',
  classNo: '05',
  publisher: '07',
  subject: '09',
};

function authExpired() {
  return new CommandError('AUTH_EXPIRED', '图书馆 OPAC 会话已失效，请运行 csucli library login 重新登录。', { exit: 4 });
}

function text(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function cleanHtml(value) {
  return text(String(value ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'"));
}

function normalizeSearchItem(item) {
  return {
    record_id: item.recordId !== undefined && item.recordId !== null ? String(item.recordId) : null,
    title: text(item.title),
    author: text(item.author),
    publisher: text(item.publisher),
    isbn: text(item.isbn),
    year: text(item.publishYear),
    lang: text(item.langCode),
    doc_code: item.docCode ?? null,
    collection: text(item.collectionName),
  };
}

function normalizeLoan(item) {
  return {
    loan_id: item.loanId !== undefined && item.loanId !== null ? String(item.loanId) : null,
    title: text(item.title),
    author: text(item.author),
    barcode: text(item.barcode),
    loan_date: text(item.loanDate || item.lendDate),
    due_date: text(item.normReturnDate),
    return_date: text(item.returnDate),
    location: text(item.locationName),
    library: text(item.borrowLib || item.libName),
    renew_count: item.renewCount ?? item.renewTimes ?? null,
  };
}

class OpacClient {
  constructor(request, session) {
    this.request = request;
    this.session = session;
  }

  headers() {
    const headers = new Headers({
      'Content-Type': 'application/json',
      'x-lang': 'CHI',
      'content-language': 'zh_CN',
      mappingPath: '',
      groupCode: this.session.group_code,
      Origin: OPAC_BASE,
      Referer: `${OPAC_BASE}/`,
      Cookie: this.session.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; '),
    });
    headers.set(this.session.jwt_header, this.session.jwt);
    return headers;
  }

  async rawCall(method, path, { query, body } = {}) {
    const url = new URL(path, OPAC_BASE);
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
    const response = await this.request(url, {
      method,
      headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403) {
      await discardBody(response);
      throw authExpired();
    }
    if (!response.ok) {
      await discardBody(response);
      if (response.status === 404) throw new CommandError('NOT_FOUND', '图书馆 OPAC 未提供该接口。', { exit: 3, status: 404 });
      if (response.status === 429) throw new CommandError('RATE_LIMITED', '图书馆 OPAC 请求过于频繁，请稍后再试。', { status: 429 });
      throw new CommandError('UPSTREAM_ERROR', `图书馆 OPAC 返回错误（HTTP ${response.status}）。`, { status: response.status });
    }
    const payload = await jsonBody(response);
    if (!object(payload)) throw new CommandError('UPSTREAM_RESPONSE', '图书馆 OPAC 返回了无法识别的数据。');
    if (payload.success === false) {
      if (payload.errCode === 401) throw authExpired();
      const message = text(payload.message) || '图书馆 OPAC 拒绝了本次请求。';
      const detail = Array.isArray(payload.data) ? `（${payload.data.map(text).filter(Boolean).join('；')}）` : '';
      throw new CommandError('LIBRARY_OPAC_ERROR', `${message}${detail}`);
    }
    return payload;
  }

  async call(method, path, options) {
    const payload = await this.rawCall(method, path, options);
    return payload.data;
  }

  async userInfo() {
    const data = await this.call('GET', '/oga/userinfo');
    const info = object(data);
    if (!info) throw new CommandError('UPSTREAM_RESPONSE', '图书馆 OPAC 未返回个人信息。');
    return {
      name: text(info.name),
      student_id: text(info.primaryId),
      department: text(info.department),
      status: text(info.status),
      expired_at: info.expirationDate ? new Date(Number(info.expirationDate)).toISOString().slice(0, 10) : null,
    };
  }

  async groupCode() {
    const data = await this.call('POST', '/find/homePage/getGroupCode', { body: { mappingPath: '' } });
    return text(object(data)?.groupCode);
  }

  async search({ keyword, field = 'keyword', matchMode = '01', page = 1, rows = 10 }) {
    const code = SEARCH_FIELDS[field] || field;
    if (!keyword) throw new CommandError('INVALID_INPUT', '搜索关键词不能为空。', { exit: 2 });
    const requestBody = await this.rawCall('GET', '/find/unify/getUnifyReruestBody', {
      query: { searchType: code, keyword, matchType: matchMode },
    });
    const body = { ...requestBody, page, rows };
    delete body.success;
    delete body.message;
    delete body.errCode;
    delete body.errorCode;
    delete body.data;
    const data = await this.call('POST', '/find/unify/search', { body });
    const result = object(data) || {};
    const list = Array.isArray(result.searchResult) ? result.searchResult.filter(object) : [];
    return {
      keyword,
      field,
      num_found: Number(result.numFound ?? list.length),
      search_result: list.map(normalizeSearchItem),
    };
  }

  async bookDetail(recordId) {
    const data = await this.call('GET', '/find/searchResultDetail/getDetail', { query: { recordId } });
    const info = object(data) || {};
    const base = object(info.baseMarcInfoDto) || {};
    const fields = (Array.isArray(info.bean2List) ? info.bean2List.filter(object) : []).map(item => ({
      label: text(item.description),
      value: cleanHtml(item.fieldVal),
    }));
    let subjects = [];
    try {
      const parsed = JSON.parse(base.subject || '[]');
      if (Array.isArray(parsed)) subjects = parsed.map(text).filter(Boolean);
    } catch {}
    return {
      record_id: String(recordId),
      title: text(base.title || base.titles),
      author: text(base.author),
      publisher: text(base.publisher),
      isbn: text(base.isbn),
      year: text(base.publishYear),
      subjects,
      fields,
    };
  }

  async loans({ page = 1, rows = 10 } = {}) {
    const data = await this.call('POST', '/find/loanInfo/loanList', {
      body: { page, rows, searchType: 1, searchContent: '', sortType: 0, startDate: null, endDate: null },
    });
    const result = object(data) || {};
    const list = Array.isArray(result.searchResult) ? result.searchResult.filter(object) : [];
    return {
      total: Number(result.numFound ?? list.length),
      quota: result.loanNum ?? null,
      page,
      loans: list.map(normalizeLoan),
    };
  }

  async loanHistory({ page = 1, rows = 10 } = {}) {
    const data = await this.call('POST', '/find/loanInfo/loanHistoryList', {
      body: { page, rows, searchType: 1, searchContent: '', sortType: 0, startDate: null, endDate: null },
    });
    const result = object(data) || {};
    const list = Array.isArray(result.searchResult) ? result.searchResult.filter(object) : [];
    return {
      total: Number(result.numFound ?? list.length),
      page,
      history: list.map(normalizeLoan),
    };
  }

  async renew(loanIds) {
    const data = await this.call('POST', '/find/lendbook/reNew', { body: { loanIds } });
    const result = object(data) || {};
    return {
      success: Number(result.success ?? 0),
      fail: Number(result.fail ?? 0),
      result: object(result.result) || {},
      message: text(result.message || ''),
    };
  }
}

module.exports = { OpacClient, SEARCH_FIELDS, authExpired };
