'use strict';

const { load } = require('cheerio');
const { CommandError, invalid } = require('../../core/errors');
const { discardBody } = require('../../core/http');

const ORIGIN = 'https://career.csu.edu.cn';
const SEARCH_TYPES = Object.freeze({ job: '1', jobfair: '2', teachin: '3', notice: '4', news: '6' });
const DETAIL_PATH = /^\/(?:(job|jobfair|teachin)\/view\/id\/([1-9]\d*)|news\/view\/aid\/([1-9]\d*)(?:\/tag\/[a-z\d]+)?)\/?$/i;

function text(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function detailLink(value) {
  if (typeof value !== 'string' || !value) return null;
  let url;
  try {
    url = new URL(value, ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== ORIGIN || url.username || url.password || url.search || url.hash) return null;
  const match = DETAIL_PATH.exec(url.pathname);
  if (!match) return null;
  return { id: match[2] ?? match[3], kind: match[1] ?? 'article', url: url.href };
}

function pageCount($) {
  const count = Number(/共\s*(\d+)\s*页/u.exec($('#mn .pages').text())?.[1]);
  return Number.isSafeInteger(count) ? count : null;
}

function listResult($, items, page) {
  if (!items.length && !/^暂无(?:数据|记录)[！!。]?$/.test(text($('#mn .nodata').text()))) {
    throw new CommandError('UPSTREAM_RESPONSE', '未识别就业网列表或空结果提示，请到网页核对。');
  }
  const totalPages = items.length ? pageCount($) : null;
  return { page, total_pages: totalPages, has_more: items.length ? totalPages === null ? null : page < totalPages : false, items };
}

function contentText(section) {
  const body = section.clone();
  body.find('script, style, iframe, noscript').remove();
  body.find('br').replaceWith('\n');
  body.find('p, div, li, tr, h2, h3, h4').append('\n');
  return body.text().split('\n').map(text).filter(Boolean).join('\n');
}

function careerPlatform(request) {
  async function page(path, params = {}) {
    const url = new URL(path, ORIGIN);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await request(url, { method: 'GET', headers: { Accept: 'text/html' } });
    if (!response.ok) {
      await discardBody(response);
      if (response.status === 404) throw new CommandError('NOT_FOUND', '未找到就业网页面。', { exit: 3 });
      throw new CommandError('UPSTREAM_RESPONSE', `就业网未返回公开页面（HTTP ${response.status}）。`);
    }
    return load(await response.text());
  }

  return {
    async search({ keyword, kind, page: index }) {
      const $ = await page('/search/list', {
        keyword, page: index, ...(kind !== 'all' && { type: SEARCH_TYPES[kind] }),
      });
      const items = $('#mn .pub-list > li').toArray().flatMap(element => {
        const row = $(element);
        const link = row.find('.css-title a').first();
        const detail = detailLink(link.attr('href'));
        const title = text(link.text());
        if (!title || !detail) return [];
        const published = /^发布时间\s*[:：]\s*(.+)$/u.exec(text(row.children('p').last().text()))?.[1] ?? null;
        return [{ ...detail, title, category: text(row.find('.side').text()) || null, published_at: published }];
      });
      return { keyword, kind, ...listResult($, items, index) };
    },
    async events({ kind, keyword, page: index }) {
      const $ = await page(`/${kind}`, { ...(keyword && { title: keyword }), page: index });
      const items = $(`#mn .infoList.${kind}List`).toArray().flatMap(element => {
        const row = $(element);
        const link = row.find('.span1 a').first();
        const detail = detailLink(link.attr('href'));
        const title = text(link.attr('title') || link.text());
        if (!title || detail?.kind !== kind) return [];
        return [{
          ...detail, title,
          time: text(row.find('.span5').text()) || null,
          location: text(row.find(kind === 'teachin' ? '.span4' : '.span3').text()) || null,
        }];
      });
      return { kind, keyword, ...listResult($, items, index) };
    },
    async read(value) {
      const detail = detailLink(value);
      if (!detail) throw invalid('请提供 search 或 events 返回的中南大学就业网详情链接。');
      const $ = await page(new URL(detail.url).pathname);
      const main = $('#mn');
      const title = text(main.find('.viewHead h1, .aTitle').first().text());
      if (!title) throw new CommandError('UPSTREAM_RESPONSE', '未识别就业网详情页，请到网页核对。');
      const fields = new Map();
      const allowed = new Set(['月薪', '招聘人数', '发布日期', '职位性质', '工作地点', '学历要求',
        '宣讲时间', '宣讲地址', '具体时间', '举办地址']);
      main.find('ul.xInfo > li').each((_, element) => {
        const row = $(element);
        const key = /^([^：:]+)[：:]/u.exec(text(row.text()))?.[1];
        const value = text(row.children('span').map((_, span) => text($(span).text())).get().join(' '));
        if (allowed.has(key) && value) fields.set(key, value);
      });
      const section = main.find(detail.kind === 'article' ? '.aContent' :
        detail.kind === 'teachin' ? '#vTab1' : '.vCon .vContent').first();
      const content = contentText(section);
      return {
        ...detail, title, employer: text(main.find('.viewHead dt').text()) || null,
        published_at: fields.get('发布日期') ?? (text(main.find('#pub_date').text()) || null),
        time: fields.get('宣讲时间') ?? fields.get('具体时间') ?? null,
        location: fields.get('宣讲地址') ?? fields.get('举办地址') ?? fields.get('工作地点') ?? null,
        job_type: fields.get('职位性质') ?? null, salary: fields.get('月薪') ?? null,
        openings: fields.get('招聘人数') ?? null, education: fields.get('学历要求') ?? null,
        content, content_available: Boolean(content),
      };
    },
  };
}

module.exports = { careerPlatform };
