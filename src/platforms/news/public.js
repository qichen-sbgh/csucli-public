'use strict';

const { load } = require('cheerio');
const { CommandError, invalid, object } = require('../../core/errors');
const { discardBody, jsonBody } = require('../../core/http');

const OFFICIAL = 'https://news.csu.edu.cn';
const UNDERGRAD = 'https://bksy.csu.edu.cn';
const GRADUATE = 'https://gra.csu.edu.cn';
const CAREER = 'https://career.csu.edu.cn';
const OA = 'https://oa.csu.edu.cn';
const SOURCES = [
  { id: 'official', name: '中南新闻网（学校首页）', url: 'https://www.csu.edu.cn/', rows: 'a[href*="/sp/#/news/info"]', link: '', date: 'span' },
  { id: 'undergrad', name: '本科生院通知通告', url: `${UNDERGRAD}/tztg.htm`, rows: '.right-list > li', link: 'a', date: 'span' },
  { id: 'graduate', name: '研究生院通知', url: `${GRADUATE}/yjsytz.htm`, rows: '.inside-news-list > li', link: 'a.title', date: '.time' },
  { id: 'career', name: '就业信息网通知公告', url: `${CAREER}/news/index/tag/tzgg`, rows: '#mn .newsList', link: '.span1 a', date: '.span2' },
];

function text(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function knownLink(value, base) {
  if (typeof value !== 'string' || !value) return null;
  let url;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.origin === OFFICIAL && url.pathname === '/sp/' && !url.search && /^#\/news\/info\?id=[1-9]\d{0,14}$/.test(url.hash)) {
    return { url, source: 'official', id: url.hash.split('=')[1] };
  }
  if ([UNDERGRAD, GRADUATE].includes(url.origin) && !url.search && !url.hash && /^\/info\/\d+\/\d+\.htm$/.test(url.pathname)) {
    return { url, source: url.origin === UNDERGRAD ? 'undergrad' : 'graduate' };
  }
  if (url.origin === CAREER && !url.search && !url.hash && /^\/news\/view\/aid\/\d+(?:\/tag\/tzgg)?\/?$/.test(url.pathname)) {
    return { url, source: 'career' };
  }
  if (url.origin === OA && url.pathname === '/con/PDFPage' && !url.hash &&
      url.searchParams.get('YWMC') === 'ZNDX_ZHBG_GGTZ' && /^[\da-f]{32}$/i.test(url.searchParams.get('JLNM') ?? '') &&
      [...url.searchParams].length === 2) {
    return { url, source: 'undergrad', linkOnly: true };
  }
  return null;
}

function plainText(value) {
  const $ = load(value, {}, false);
  $('script, style, iframe, noscript').remove();
  $('br').replaceWith('\n');
  $('p, li, div, tr, h2, h3, h4').append('\n');
  return $.root().text().split('\n').map(text).filter(Boolean).join('\n');
}

function dateIn(value) {
  return /\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?::\d{2})?)?|\d{4}年\d{1,2}月\d{1,2}日(?: \d{2}:\d{2})?/u.exec(text(value))?.[0] ?? null;
}

function publicNews(request) {
  async function fetchPage(url, options) {
    const response = await request(new URL(url), options);
    if (response.ok) return response;
    await discardBody(response);
    if (response.status === 404) throw new CommandError('NOT_FOUND', '未找到公开资讯页面。', { exit: 3 });
    throw new CommandError('UPSTREAM_RESPONSE', `公开资讯站点未返回可读内容（HTTP ${response.status}）。`);
  }

  async function page(url) {
    const response = await fetchPage(url, { method: 'GET', headers: { Accept: 'text/html' } });
    return load(await response.text());
  }

  return {
    sources: () => ({ sources: SOURCES.map(({ id, name, url }) => ({ id, name, url })) }),
    async feed({ source, keyword, page: index, limit }) {
      const config = SOURCES.find(item => item.id === source);
      if (!config) throw invalid('未知公开资讯来源。');
      const $ = await page(config.url);
      const seen = new Set();
      const articles = $(config.rows).toArray().flatMap(element => {
        const row = $(element);
        const link = config.link ? row.find(config.link).first() : row;
        const entry = knownLink(link.attr('href'), config.url);
        const title = text(link.attr('title') || link.find('h3').text() || link.text());
        if (!title || entry?.source !== source || seen.has(entry.url.href)) return [];
        seen.add(entry.url.href);
        return [{
          title, source, publish_time: dateIn(row.find(config.date).text()),
          url: entry.url.href,
        }];
      });
      if (!articles.length && !/^(暂无数据|暂无通知)[！!。]?$/.test(text($('#mn .nodata').text()))) {
        throw new CommandError('UPSTREAM_RESPONSE', '未识别公开资讯列表，不能确认是否有结果。');
      }
      const matches = keyword ? articles.filter(item => item.title.toLowerCase().includes(keyword.toLowerCase())) : articles;
      const start = (index - 1) * limit;
      return {
        source, keyword, page: index, limit, scope: 'source_page', total: matches.length,
        has_more: start + limit < matches.length, articles: matches.slice(start, start + limit),
      };
    },
    async read(value) {
      const entry = knownLink(value);
      if (!entry) throw invalid('请提供 news public feed 或 search 返回的公开资讯链接。');
      const result = { source: entry.source, url: entry.url.href, content_format: 'text' };
      if (entry.linkOnly) return { ...result, title: null, publish_time: null, content: '', content_available: false };
      if (entry.source === 'official') {
        const response = await fetchPage(`${OFFICIAL}/sp/news/showView`, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ id: entry.id, preview: 'false' }),
        });
        const payload = await jsonBody(response);
        if (payload?.code !== 0 || !object(payload.data) || !text(payload.data.bt)) {
          throw new CommandError('UPSTREAM_RESPONSE', '新闻网未返回可识别的公开文章。');
        }
        const content = plainText(typeof payload.data.nr === 'string' ? payload.data.nr : '');
        return { ...result, title: text(payload.data.bt), publish_time: dateIn(payload.data.fbsj), content, content_available: Boolean(content) };
      }
      const $ = await page(entry.url);
      const body = $(entry.source === 'career' ? '#mn .aContent' : '#vsb_content').first();
      const title = text((entry.source === 'career' ? $('#mn .aTitle').first().text() :
        entry.source === 'graduate' ? $('.article-title').first().text() :
          body.prevAll('div[align=center]').last().text()) || $('title').text());
      if (!body.length || !title) throw new CommandError('UPSTREAM_RESPONSE', '未识别公开资讯详情页，请查看原文。');
      const content = plainText(body.html() || '');
      const publishTime = dateIn(entry.source === 'career' ? $('#pub_date').text() :
        entry.source === 'graduate' ? $('.article-time-view').text() : body.prev('div').text());
      return { ...result, title, publish_time: publishTime, content, content_available: Boolean(content) };
    },
  };
}

module.exports = { publicNews, PUBLIC_SOURCE_IDS: SOURCES.map(source => source.id) };
