'use strict';

const { Option } = require('commander');
const { invalid, positiveId } = require('../core/errors');
const { clean, table } = require('./output');

function keywordText(value) {
  const keyword = String(value).trim();
  if (!keyword || keyword.length > 100) throw invalid('关键词须为 1 到 100 个字符。');
  return keyword;
}

function pageNumber(value) {
  const page = positiveId(value, '页码');
  if (page > 10000) throw invalid('页码不能超过 10000。');
  return page;
}

function renderList(data, fields) {
  return `第 ${data.page} 页${data.total_pages ? ` / ${data.total_pages} 页` : ''}，本页 ${data.items.length} 条。\n` +
    table(data.items, fields);
}

function renderRead(data) {
  return [
    data.title, data.employer && `单位：${data.employer}`, data.published_at && `发布日期：${data.published_at}`,
    data.time && `活动时间：${data.time}`, data.location && `地点：${data.location}`,
    data.job_type && `职位性质：${data.job_type}`, data.salary && `月薪：${data.salary}`,
    data.openings && `人数：${data.openings}`, data.education && `学历要求：${data.education}`,
    `原文：${data.url}`, data.content || '未提取到正文，请打开原网页核对。',
  ].filter(Boolean).map(clean).join('\n');
}

function registerCareer(program, platform, action) {
  const root = program.command('career').description('中南大学就业信息网（公开查询，无需登录）');
  action(root.command('search <keyword>').description('搜索就业网公开信息')
    .addOption(new Option('--kind <kind>', '信息类别').choices(['all', 'job', 'teachin', 'jobfair', 'notice', 'news']).default('all'))
    .option('--page <n>', '页码（从 1 开始）', '1'), (options, keyword) => platform.search({
    keyword: keywordText(keyword), kind: options.kind, page: pageNumber(options.page),
  }), data => renderList(data, ['kind', 'category', 'title', 'published_at', 'url']));

  action(root.command('events').description('列出公开宣讲会或招聘会')
    .addOption(new Option('--kind <kind>', '活动类别').choices(['teachin', 'jobfair']).default('teachin'))
    .option('--keyword <text>', '按活动标题筛选')
    .option('--page <n>', '页码（从 1 开始）', '1'), options => platform.events({
    kind: options.kind, keyword: options.keyword === undefined ? null : keywordText(options.keyword),
    page: pageNumber(options.page),
  }), data => renderList(data, ['title', 'time', 'location', 'url']));

  action(root.command('read <url>').description('查看就业网公开详情与原文入口'),
    (_, url) => platform.read(url), renderRead);
}

module.exports = { registerCareer };
