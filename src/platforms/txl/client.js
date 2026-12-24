'use strict';

const { CommandError, invalid, object, positiveId } = require('../../core/errors');
const { WxxyClient, cleanText } = require('../wxxy/client');

function flattenUsers(value, output = []) {
  if (Array.isArray(value)) {
    for (const item of value) flattenUsers(item, output);
  } else if (object(value)) {
    if ('xgh' in value || 'realname' in value) output.push(value);
    else for (const item of Object.values(value)) flattenUsers(item, output);
  }
  return output;
}

const FIELD_NAMES = new Map([
  ['xgh', 'student_id'],
  ['realname', 'name'],
  ['depart', 'department'],
  ['url', 'detail_url'],
]);

function normalizeUser(item) {
  const studentId = cleanText(item.xgh);
  const name = cleanText(item.realname);
  if (!studentId || !name) return null;
  const user = {
    student_id: studentId,
    name,
  };
  for (const [key, value] of Object.entries(item)) {
    if (key === 'xgh' || key === 'realname' || value === null || value === undefined) continue;
    const outputKey = FIELD_NAMES.get(key) || key;
    if (typeof value === 'string') user[outputKey] = cleanText(value);
    else if (['number', 'boolean'].includes(typeof value)) user[outputKey] = value;
  }
  return user;
}

function normalizeCategory(item) {
  const id = cleanText(item.id);
  const name = cleanText(item.name);
  if (!id || !name) return null;
  return { id, name, searchable: cleanText(item.type) === '0' };
}

class TxlClient extends WxxyClient {
  constructor(request, session) {
    super(request, session, { errorCode: 'TXL_ERROR' });
  }

  async categories() {
    const data = await this.send('/csubook/wap/default/lists');
    const categories = (Array.isArray(data.list) ? data.list : [])
      .filter(object)
      .map(normalizeCategory)
      .filter(Boolean);
    return { categories };
  }

  async searchableCategories() {
    const { categories } = await this.categories();
    const searchable = categories.filter(item => item.searchable);
    if (!searchable.length) {
      throw new CommandError('NOT_FOUND', '通讯录没有可搜索的学生分类。', { exit: 3 });
    }
    return searchable;
  }

  async search({ keyword, page = 1, limit = 20 } = {}) {
    const query = cleanText(keyword);
    if (!query) throw invalid('搜索关键词不能为空。');
    if (query.length > 80) throw invalid('搜索关键词不能超过 80 个字符。');
    const pageNumber = positiveId(page, 'page');
    const limitNumber = positiveId(limit, 'limit');
    if (limitNumber > 100) throw invalid('limit 必须在 1 到 100 之间。');
    const categories = await this.searchableCategories();
    const results = await Promise.all(categories.map(category => this.send('/csubook/wap/default/users', {
      form: { id: category.id, keyword: query },
    })));
    const seen = new Map();
    const matches = [];
    for (const data of results) {
      for (const record of flattenUsers(data.list)) {
        const user = normalizeUser(record);
        if (!user) continue;
        const existing = matches[seen.has(user.student_id) ? seen.get(user.student_id) : -1];
        if (existing) {
          for (const [key, value] of Object.entries(user)) {
            if ((existing[key] === undefined || existing[key] === '') && value !== undefined && value !== '') {
              existing[key] = value;
            }
          }
          continue;
        }
        seen.set(user.student_id, matches.length);
        matches.push(user);
      }
    }
    const start = (pageNumber - 1) * limitNumber;
    const students = matches.slice(start, start + limitNumber);
    return {
      keyword: query,
      page: pageNumber,
      limit: limitNumber,
      total: matches.length,
      students,
      has_more: start + students.length < matches.length,
    };
  }
}

module.exports = { TxlClient, flattenUsers, normalizeUser };
