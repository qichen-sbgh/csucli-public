'use strict';

const { Option } = require('commander');
const { invalid } = require('../core/errors');
const { publicNews, PUBLIC_SOURCE_IDS } = require('../platforms/news/public');
const {
  loginCasPlatform, platformLogout, platformStatus,
  renderLogout, renderPlatformLogin, renderSessionStatus,
} = require('./cas-login');
const { clean, table } = require('./output');

const ARTICLE_FIELDS = ['id', 'cid', 'title', 'publish_time', 'site_name', 'author', 'publisher', 'reader', 'praise', 'url'];

function positiveInt(value, name, { min = 1, max = 100000 } = {}) {
  const text = String(value ?? '').trim();
  const number = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw invalid(`${name} 必须是 ${min} 到 ${max} 的整数。`);
  }
  return number;
}

function renderSources(data) {
  if (!data.categories.length) return '没有可用的资讯栏目。';
  const lines = [`资讯栏目 ${data.total_categories} 个，来源站点 ${data.total_sources} 个：`];
  for (const category of data.categories) {
    const sites = category.sites.map(site => `${site.name}（${site.id}${site.subscribed ? '，已订阅' : ''}）`).join('、');
    lines.push(`${category.id}. ${category.name}（${category.sites.length}）${sites ? `：${sites}` : ''}`);
  }
  return lines.join('\n');
}

function articleTable(articles) {
  return table(articles, ARTICLE_FIELDS);
}

function renderFeed(data) {
  const lines = [`首页信息流：第 ${data.page} 页，本页 ${data.articles.length} 条`];
  if (data.top.length) lines.push('置顶：', articleTable(data.top));
  if (data.articles.length) lines.push(articleTable(data.articles));
  else lines.push('这一页没有文章。');
  if (data.has_more) lines.push('还有更多文章，可加 --page <页码> 继续查看。');
  return lines.join('\n');
}

function renderSearch(data) {
  const lines = [`关键词：${data.keyword}，第 ${data.page} 页`];
  if (data.articles.length) lines.push(articleTable(data.articles));
  else lines.push('没有找到相关文章。');
  if (data.has_more) lines.push('还有更多结果，可加 --page <页码> 继续查看。');
  return lines.join('\n');
}

function renderRead(data) {
  const lines = [
    `标题：${data.title}`,
    `来源：${data.info_from || data.site_name || '-'}`,
    `发布时间：${data.publish_time || '-'}`,
    `作者：${data.author || '-'}`,
    `发布者：${data.publisher || '-'}`,
  ];
  if (data.reader || data.praise) lines.push(`阅读：${data.reader || '-'}，点赞：${data.praise || '-'}`);
  if (data.url) lines.push(`原文：${data.url}`);
  if (data.desc) lines.push(`摘要：${data.desc}`);
  if (data.attachments.length) {
    lines.push('附件：');
    for (const attachment of data.attachments) lines.push(`- ${attachment.name}：${attachment.url}`);
  }
  if (data.content_format === 'html') {
    lines.push('正文 HTML：', data.content_html);
  } else if (data.content) {
    lines.push('正文：', data.content);
  } else {
    lines.push('正文为空。');
  }
  return lines.join('\n');
}

function registerPublicNews(root, request, action) {
  const group = root.command('public').description('公开资讯与公告（无需登录）');
  const platform = publicNews(request);
  action(group.command('sources').description('列出公开资讯来源'), platform.sources,
    data => table(data.sources, ['id', 'name', 'url']));

  function listing(command) {
    return command.addOption(new Option('--source <id>', '公开来源').choices(PUBLIC_SOURCE_IDS).default('official'))
      .option('--page <n>', '当前来源页内的结果页码', '1')
      .option('--limit <n>', '每页条数（1-100）', '20');
  }
  function feed(options, keyword = null) {
    return platform.feed({
      source: options.source, keyword,
      page: positiveInt(options.page, 'page'), limit: positiveInt(options.limit, 'limit', { max: 100 }),
    });
  }
  const render = data => `来源：${data.source}，当前来源页内共 ${data.total} 条匹配。\n` +
    table(data.articles, ['title', 'publish_time', 'url']);
  action(listing(group.command('feed').description('查看选定来源的近期资讯')), options => feed(options), render);
  action(listing(group.command('search <keyword>').description('在来源的当前公开列表页内搜索标题')), (options, value) => {
    const keyword = value.trim();
    if (!keyword) throw invalid('搜索关键词不能为空。');
    return feed(options, keyword);
  }, render);
  action(group.command('read <url>').description('读取公开文章正文或显示原文入口'), (_, url) => platform.read(url),
    data => [data.title, data.publish_time, data.url, data.content || '未提取到正文，请打开原网页。']
      .filter(Boolean).map(clean).join('\n'));
}

function registerNews(program, platform, context, action) {
  const { terminal } = context;
  const query = action.casQuery('news');
  const root = program.command('news').description('校内资讯（学工号和公开来源，只读）');
  registerPublicNews(root, context.request, action);

  action.session(root.command('login')
    .option('--force', '不复用已有会话，重新登录')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤')
    .description('通过学校 CAS 登录学工号（通讯录和资讯共用会话）'),
  options => loginCasPlatform(options, context, 'news', platform), renderPlatformLogin);

  action(root.command('status')
    .option('--verify', '请求资讯服务核对远端会话')
    .description('检查本地学工号会话'),
  options => platformStatus(platform, 'news', options.verify), renderSessionStatus);

  action.session(root.command('logout').description('清除本地学工号会话（通讯录和资讯共用）'),
    options => platformLogout(platform, 'news', terminal, options), renderLogout);

  query(root.command('sources').description('列出资讯栏目和来源站点（只读）'),
    () => platform.client().sources(), renderSources);

  query(root.command('feed').description('查看首页资讯流（只读）')
    .option('--page <n>', '页码（从 1 开始）', '1')
    .option('--limit <n>', '每页条数（1-100）', '20'), async options => {
    const page = positiveInt(options.page, 'page');
    const limit = positiveInt(options.limit, 'limit', { max: 100 });
    return platform.client().feed({ page, limit });
  }, renderFeed);

  query(root.command('search <keyword>').description('按关键词搜索校内资讯（只读）')
    .option('--page <n>', '页码（从 1 开始）', '1')
    .option('--limit <n>', '每页条数（1-100）', '20'), async (options, keyword) => {
    const query = String(keyword ?? '').trim();
    if (!query) throw invalid('搜索关键词不能为空。');
    const page = positiveInt(options.page, 'page');
    const limit = positiveInt(options.limit, 'limit', { max: 100 });
    return platform.client().search({ keyword: query, page, limit });
  }, renderSearch);

  query(root.command('read <id>').description('查看文章正文（只读）')
    .requiredOption('--cid <cid>', '文章所属来源 cid（从 feed/search 结果获取）')
    .option('--html', '输出原始 HTML 正文'), async (options, id) => platform.client().read({
    id,
    cid: options.cid,
    html: options.html === true,
  }), renderRead);
}

module.exports = { registerNews };
