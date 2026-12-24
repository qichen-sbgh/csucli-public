'use strict';

const { load } = require('cheerio');
const { invalid, object, positiveId } = require('../../core/errors');
const { WxxyClient, cleanText } = require('../wxxy/client');
const { BASE_URL } = require('../wxxy/session');

function htmlToText(value) {
  if (typeof value !== 'string' || !value) return '';
  const document = load(value.replace(/<(?:br|\/p|\/div)\b[^>]*>/gi, '\n'), {}, false);
  document('script, style').remove();
  return document.root().text()
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, ' ')
    .trim();
}

function safeUrl(value) {
  const raw = cleanText(value);
  if (!raw) return '';
  try {
    const url = new URL(raw, BASE_URL);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function normalizeUrls(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.map(safeUrl).filter(Boolean);
}

function normalizeAttachments(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.map(item => {
    if (typeof item === 'string') {
      const url = safeUrl(item);
      return url ? { name: url.split('/').pop(), url } : null;
    }
    if (!object(item)) return null;
    const url = safeUrl(item.url ?? item.href ?? '');
    if (!url) return null;
    return { name: cleanText(item.name ?? item.title) || url.split('/').pop(), url };
  }).filter(Boolean);
}

function normalizeArticle(item) {
  if (!object(item)) return null;
  const id = cleanText(item.id);
  const cid = cleanText(item.cid);
  if (!id) return null;
  return {
    id,
    cid,
    title: cleanText(item.title),
    desc: htmlToText(item.desc),
    publish_time: cleanText(item.publish_time),
    site_name: cleanText(item.site_name),
    author: cleanText(item.author),
    publisher: cleanText(item.publisher),
    reader: cleanText(item.reader),
    praise: cleanText(item.praise),
    url: safeUrl(item.url),
    app_url: safeUrl(item.app_url),
    picurl: normalizeUrls(item.picurl),
    attachments: normalizeAttachments(item.attachment),
  };
}

function normalizeArticles(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const articles = [];
  for (const item of value) {
    const article = normalizeArticle(item);
    if (!article) continue;
    const key = `${article.cid}:${article.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    articles.push(article);
  }
  return articles;
}

function normalizeSources(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(object).map(category => ({
    id: cleanText(category.id),
    name: cleanText(category.name),
    subscribed: Boolean(Number(category.subscribe)),
    sites: (Array.isArray(category.sites) ? category.sites : [])
      .filter(object)
      .map(site => ({
        id: cleanText(site.id),
        name: cleanText(site.name),
        subscribed: Boolean(Number(site.subscribe)),
      }))
      .filter(site => site.id && site.name),
  })).filter(category => category.id && category.name);
}

function validRef(value, label) {
  const reference = cleanText(value);
  if (!reference || !/^[A-Za-z0-9_-]{1,160}$/.test(reference)) throw invalid(`${label} 格式无效。`);
  return reference;
}

class NewsClient extends WxxyClient {
  constructor(request, session) {
    super(request, session, { errorCode: 'NEWS_ERROR' });
  }

  async classifies() {
    const data = await this.send('/csunews/wap/default/classifies');
    const categories = normalizeSources(data.list);
    return {
      categories,
      total_categories: categories.length,
      total_sources: categories.reduce((sum, category) => sum + category.sites.length, 0),
    };
  }

  async sources() {
    return this.classifies();
  }

  async feed({ page = 1, limit = 20 } = {}) {
    const pageNumber = positiveId(page, 'page');
    const limitNumber = positiveId(limit, 'limit');
    if (limitNumber > 100) throw invalid('limit 必须在 1 到 100 之间。');
    const data = await this.send('/csunews/wap/default/news-list', {
      form: { cid: 'follow', page: String(pageNumber), pageSize: String(limitNumber) },
    });
    const rawList = Array.isArray(data.list) ? data.list : [];
    return {
      feed: 'follow',
      page: pageNumber,
      limit: limitNumber,
      top: normalizeArticles(data.top),
      articles: normalizeArticles(rawList),
      has_more: rawList.length >= limitNumber,
    };
  }

  async search({ keyword, page = 1, limit = 20 } = {}) {
    const query = cleanText(keyword);
    if (!query) throw invalid('搜索关键词不能为空。');
    if (query.length > 80) throw invalid('搜索关键词不能超过 80 个字符。');
    const pageNumber = positiveId(page, 'page');
    const limitNumber = positiveId(limit, 'limit');
    if (limitNumber > 100) throw invalid('limit 必须在 1 到 100 之间。');
    const data = await this.send('/csunews/wap/default/search', {
      form: { keyword: query, page: String(pageNumber), pageSize: String(limitNumber) },
    });
    const rawList = Array.isArray(data.list) ? data.list : [];
    return {
      keyword: query,
      page: pageNumber,
      limit: limitNumber,
      articles: normalizeArticles(rawList),
      has_more: rawList.length >= limitNumber,
    };
  }

  async read({ id, cid, html = false } = {}) {
    const articleId = validRef(id, 'id');
    const channelId = validRef(cid, 'cid');
    const data = await this.send('/csunews/wap/default/news-detail', {
      form: { id: articleId, cid: channelId },
    });
    const info = object(data.info) ? data.info : {};
    const article = normalizeArticle({ ...info, id: info.id ?? articleId, cid: info.cid ?? channelId });
    const contentHtml = typeof info.content === 'string' ? info.content : '';
    return {
      ...article,
      info_from: cleanText(info.info_from),
      content_format: html ? 'html' : 'text',
      ...(html ? { content_html: contentHtml } : { content: htmlToText(contentHtml) }),
    };
  }
}

module.exports = { NewsClient, htmlToText, normalizeArticle, normalizeArticles };
