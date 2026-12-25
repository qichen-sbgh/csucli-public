'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { run } = require('../src/cli');

const PREFIX = 'https://career.csu.edu.cn';
const html = (body, status = 200) => new Response(`<main id="mn">${body}</main>`, { status });

async function invoke(args, route) {
  let stdout = '';
  const exit = await run(['--json', ...args], {
    env: { CSUCLI_USERNAME: 'example-account', CSUCLI_PASSWORD: 'example-password' },
    io: { interactive: false },
    stdout: { write: value => { stdout += value; } },
    credentialStore: { get: () => assert.fail('public queries must not access credentials') },
    fetchImpl(url, options) {
      assert.equal(url.origin, PREFIX);
      assert.equal(options.redirect, 'manual');
      assert.equal(options.method, 'GET');
      assert.deepEqual(options.headers, { Accept: 'text/html' });
      return route(url);
    },
  });
  return { exit, ...JSON.parse(stdout) };
}

test('career search passes category and page and extracts only trusted detail links', async () => {
  const result = await invoke(['career', 'search', '软件 & 实习', '--kind', 'job', '--page', '2'], url => {
    assert.equal(url.pathname, '/search/list');
    assert.deepEqual(Object.fromEntries(url.searchParams), { keyword: '软件 & 实习', type: '1', page: '2' });
    return html(`<ul class="pub-list">
      <li><div class="side">职位信息</div><p class="css-title"><a href="/job/view/id/1"><strong>软件</strong>实习生</a></p>
      <p>发布时间：2026-01-02</p></li>
      <li><p class="css-title"><a href="https://example.test/job/view/id/2">外链</a></p></li>
    </ul><div class="pages">共3页</div>`);
  });
  assert.equal(result.exit, 0);
  assert.equal(result.data.has_more, true);
  assert.deepEqual(result.data.items, [{
    id: '1', kind: 'job', url: `${PREFIX}/job/view/id/1`, title: '软件实习生',
    published_at: '2026-01-02', category: '职位信息',
  }]);
});

test('career lists events and reads available detail without using contact fields', async () => {
  for (const [kind, locationClass] of [['teachin', 'span4'], ['jobfair', 'span3']]) {
    const list = await invoke(['career', 'events', '--kind', kind], url => {
      assert.equal(url.pathname, `/${kind}`);
      return html(`<ul class="infoList ${kind}List"><li class="span1"><a href="/${kind}/view/id/1">示例活动</a></li>
        <li class="${locationClass}">示例教学楼</li><li class="span5">2026-01-02 13:00-15:00</li></ul>`);
    });
    assert.equal(list.exit, 0);
    assert.equal(list.data.items[0].location, '示例教学楼');
  }
  const detail = await invoke(['career', 'read', `${PREFIX}/teachin/view/id/1`], () => html(`
    <div class="viewHead"><h1>示例宣讲</h1><dt>示例机构</dt></div>
    <ul class="xInfo"><li>宣讲时间：<span>2026-01-02 13:00-15:00</span></li>
    <li>宣讲地址：<span>示例教学楼</span></li><li>招聘部门电话：<span>private-fixture</span></li></ul>
    <div id="vTab1"><p>公开正文</p><script>不执行</script></div>`));
  assert.equal(detail.exit, 0);
  assert.equal(detail.data.content, '公开正文');
  assert.equal(detail.data.employer, '示例机构');
  assert.equal(detail.data.location, '示例教学楼');
  assert.doesNotMatch(JSON.stringify(detail), /private-fixture|不执行/);
});

test('career differentiates empty, invalid markup, dynamic content and blocked redirects', async () => {
  const empty = await invoke(['career', 'search', '不存在'], () => html('<div class="nodata">暂无数据！</div>'));
  assert.deepEqual(empty.data.items, []);
  const unknown = await invoke(['career', 'search', '示例'], () => html('<div>登录</div>'));
  assert.equal(unknown.error.code, 'UPSTREAM_RESPONSE');
  const link = `${PREFIX}/news/view/aid/1/tag/tzgg`;
  const dynamic = await invoke(['career', 'read', link], () => html('<div class="aTitle">示例公告</div><div class="aContent"><section></section></div>'));
  assert.equal(dynamic.data.content_available, false);
  const blocked = await invoke(['career', 'read', 'https://example.test/job/view/id/1'], () => assert.fail('Do not fetch'));
  assert.equal(blocked.error.code, 'INVALID_INPUT');
  const redirect = await invoke(['career', 'search', '示例'], () => new Response(null, {
    status: 302, headers: { Location: 'https://example.test/' },
  }));
  assert.equal(redirect.error.code, 'UPSTREAM_RESPONSE');
});

test('career command metadata is offline and read-only', async () => {
  const result = await invoke(['self', 'commands', 'career'], () => assert.fail('Do not fetch'));
  assert.deepEqual(result.data.commands.map(command => [command.path.at(-1), command.effects]),
    [['search', []], ['events', []], ['read', []]]);
});
