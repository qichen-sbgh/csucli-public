'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { run } = require('../src/cli');

async function invoke(args, fetchImpl = () => assert.fail('Unexpected request')) {
  let stdout = '';
  const exit = await run(['--json', ...args], {
    env: { CSUCLI_USERNAME: 'example-account', CSUCLI_PASSWORD: 'example-password' },
    io: { interactive: false },
    stdout: { write: chunk => { stdout += chunk; } },
    credentialStore: { get: () => assert.fail('Public news must not read credentials') },
    fetchImpl(url, options) {
      assert.equal(options.redirect, 'manual');
      assert.equal(new Headers(options.headers).has('Cookie'), false);
      return fetchImpl(url, options);
    },
  });
  return { exit, ...JSON.parse(stdout) };
}

test('news public discovers sources offline without changing CAS effects', async () => {
  const result = await invoke(['news', 'public', 'sources']);
  assert.deepEqual(result.data.sources.map(item => item.id), ['official', 'undergrad', 'graduate', 'career']);
  const index = await invoke(['self', 'commands', 'news']);
  const list = index.data.commands.filter(command => command.path[1] === 'public');
  assert.equal(list.length, 4);
  assert.ok(list.every(command => !command.effects.length));
  assert.deepEqual(index.data.commands.find(command => command.path[1] === 'search').effects, [{ kind: 'session_write' }]);
});

test('news public search reports current-source scope and filters trusted links', async () => {
  const result = await invoke(['news', 'public', 'search', '公示', '--source', 'graduate', '--limit', '1'], url => {
    assert.equal(url.href, 'https://gra.csu.edu.cn/yjsytz.htm');
    return new Response(`<ul class="inside-news-list">
      <li><a class="title" href="info/1001/1001.htm">示例公示</a><span class="time">2026-01-02</span></li>
      <li><a class="title" href="info/1001/1001.htm">示例公示重复</a></li>
      <li><a class="title" href="info/1001/1002.htm">另一公示</a></li>
      <li><a class="title" href="https://example.test/info/1001/1003.htm">外部公示</a></li>
    </ul>`);
  });
  assert.equal(result.exit, 0);
  assert.equal(result.data.scope, 'source_page');
  assert.equal(result.data.total, 2);
  assert.equal(result.data.has_more, true);
  assert.equal(result.data.articles[0].publish_time, '2026-01-02');
});

test('public news reads known details without forwarding input links or returning raw fields', async () => {
  const official = await invoke(['news', 'public', 'read', 'https://news.csu.edu.cn/sp/#/news/info?id=12'], (url, options) => {
    assert.equal(url.href, 'https://news.csu.edu.cn/sp/news/showView');
    assert.equal(options.method, 'POST');
    assert.deepEqual([...options.body], [['id', '12'], ['preview', 'false']]);
    return Response.json({ code: 0, data: {
      bt: '示例新闻', fbsj: '2026-01-02 10:00:00', nr: '<p>一段正文</p><script>private-fixture</script>', extra: 'private-fixture',
    } });
  });
  assert.equal(official.data.content, '一段正文');
  assert.doesNotMatch(JSON.stringify(official), /private-fixture/);
  const article = await invoke(['news', 'public', 'read', 'https://bksy.csu.edu.cn/info/1001/1001.htm'], () =>
    new Response('<div><div align="center">示例公告</div><div align="center">2026年01月02日</div><div id="vsb_content"><p>正文</p></div></div>'));
  assert.equal(article.data.title, '示例公告');
  assert.equal(article.data.content_available, true);
  const linkOnly = await invoke(['news', 'public', 'read',
    'https://oa.csu.edu.cn/con/PDFPage?YWMC=ZNDX_ZHBG_GGTZ&JLNM=1234567890ABCDEF1234567890ABCDEF']);
  assert.equal(linkOnly.data.content_available, false);
  const invalid = await invoke(['news', 'public', 'read', 'https://news.csu.edu.cn/sp/#/news/info?id=12&preview=1']);
  assert.equal(invalid.error.code, 'INVALID_INPUT');
});

test('news public does not treat unexpected markup or redirects as empty', async () => {
  for (const response of [new Response('<h1>登录</h1>'), new Response(null, {
    status: 302, headers: { Location: 'https://example.test/' },
  })]) {
    const result = await invoke(['news', 'public', 'feed'], () => response);
    assert.equal(result.error.code, 'UPSTREAM_RESPONSE');
  }
});
