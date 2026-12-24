'use strict';

const { load } = require('cheerio');

function clean(value) {
  return String(value ?? '').replace(/[\x00-\x09\x0B-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/g, ' ');
}

function fromHtml(value) {
  if (typeof value !== 'string') return '';
  const document = load(value.replace(/<(?:br|\/p|\/div)\b[^>]*>/gi, '\n'), {}, false);
  document('script, style').remove();
  return clean(document.root().text()).trim();
}

function table(rows, fields) {
  if (!rows.length) return '没有找到记录。';
  const lines = [fields.join('\t')];
  for (const row of rows) {
    lines.push(fields.map(field => clean(row[field] ?? '-').replace(/\n/g, ' ')).join('\t'));
  }
  return lines.join('\n');
}

function writeResult(output, json, result, renderer) {
  const data = json
    ? JSON.stringify({ schema_version: 1, ok: true, data: result })
    : renderer ? renderer(result) : clean(JSON.stringify(result, null, 2));
  output.write(`${data}\n`);
}

function writeError(output, errorOutput, json, error) {
  if (json) {
    output.write(`${JSON.stringify({
      schema_version: 1, ok: false, error: {
        code: error.code, message: error.message,
        ...(error.actionUrl && { action_url: error.actionUrl }),
        ...(error.details && { details: error.details }),
      },
    })}\n`);
  } else {
    errorOutput.write(`错误：${clean(error.message)}\n`);
    if (error.actionUrl) errorOutput.write(`官方浏览器入口：${clean(error.actionUrl)}\n`);
  }
}

module.exports = { clean, fromHtml, table, writeError, writeResult };
