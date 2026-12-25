'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');
const { weekActive } = require('../src/platforms/jwc/client');
const { BASE_URL, createState } = require('../src/platforms/jwc/session');

const IDENTITY = 'https://ca.csu.edu.cn';
const SERVICE = `${BASE_URL}/sso.jsp`;
const LOGIN_URL = `${IDENTITY}/authserver/login?service=${encodeURIComponent(SERVICE)}`;
const HOME = `${BASE_URL}/jsxsd/framework/xsMain.jsp`;
const fakeSession = {
  schema_version: 1,
  base_url: BASE_URL,
  cookies: [{ name: 'JSESSIONID', value: 'jwc-session', domain: 'csujwc.its.csu.edu.cn', path: '/' }],
};
const HOME_HTML = `<html><body>
  <div id="Top1_divLoginName">
    <a href="https://cert.csu.edu.cn/student/">可信成绩认证网</a>
    <a href="javascript:go_byxt();">新毕业设计系统</a>
    &nbsp;&nbsp;示例学生甲(9999700001)
  </div>
</body></html>`;

function response(body, { status = 200, headers = {} } = {}) {
  return new Response(body, { status, headers });
}

function redirect(location, { cookies = [] } = {}) {
  const headers = new Headers({ Location: location });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

function tempDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-jwc-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function harness(context, handler, { session = fakeSession, saved = null } = {}) {
  const directory = tempDirectory(context);
  const state = createState(directory);
  if (session) state.saveSession(session);
  const requests = [];
  let stored = saved;
  const credentialStore = {
    supported: true,
    get: () => stored,
    save(value) { stored = value; },
    clear() { const found = stored !== null; stored = null; return found; },
  };
  async function invoke(args) {
    let stdout = '';
    let stderr = '';
    const exit = await run(args, {
      env: { CSUCLI_DATA_DIR: directory },
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } },
      fetchImpl: async (url, options) => {
        requests.push({ url, options });
        return handler(url, options, requests.length);
      },
      credentialStore,
      io: { interactive: false },
      now: () => new Date('2026-12-22T12:00:00Z'),
    });
    return { exit, stdout, stderr, payload: stdout ? JSON.parse(stdout) : null };
  }
  return { invoke, requests, state, directory };
}

test('jwc login follows CAS to the academic system and saves only jwc cookies', async context => {
  let submitted = false;
  const app = harness(context, async (url, options) => {
    if (url.href === SERVICE) return redirect(LOGIN_URL);
    if (url.pathname === '/authserver/login' && options.method === 'POST') {
      submitted = true;
      assert.equal(options.body.get('username'), 'student');
      assert.ok(options.body.get('password'));
      assert.notEqual(options.body.get('password'), 'raw-password');
      return redirect(`${SERVICE}?ticket=ST-1`, {
        cookies: ['CASTGC=castgc-value; Path=/; Secure; HttpOnly'],
      });
    }
    if (url.href === LOGIN_URL) {
      assert.equal(submitted, false);
      return response(`<html><form id="pwdFromId" action="/authserver/login">
        <input name="username"><input name="password"><input name="captcha">
        <input id="pwdEncryptSalt" value="0011223344556677"><input name="execution" value="e1">
      </form></html>`, {
        headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'JSESSIONID=identity-session; Path=/; Secure; HttpOnly' },
      });
    }
    if (url.pathname === '/authserver/checkNeedCaptcha.htl') {
      return response('{"isNeed":false}', { headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.href === `${SERVICE}?ticket=ST-1`) {
      return redirect(`${BASE_URL}/jsxsd/xk/LoginToXk?ticket=ST-1&methodlogin`);
    }
    if (url.pathname === '/jsxsd/xk/LoginToXk') {
      return redirect(HOME, { cookies: ['JSESSIONID=jwc-session; Path=/; HttpOnly'] });
    }
    if (url.href === HOME) {
      return response(HOME_HTML, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  }, { session: null, saved: { username: 'student', password: 'raw-password' } });

  const result = await app.invoke(['--json', 'jwc', 'login']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.name, '示例学生甲');
  assert.equal(result.payload.data.student_id, '9999700001');
  assert.equal(result.payload.data.reused_session, false);
  const session = app.state.session();
  assert.deepEqual(session.cookies.map(cookie => cookie.name), ['JSESSIONID']);
  assert.ok(!JSON.stringify(session).includes('castgc-value'));
  assert.ok(!JSON.stringify(session).includes('identity-session'));
});

test('jwc profile, terms and grades parse the academic tables', async context => {
  const gradePage = `<html><body>
    <select name="xnxq01id" id="xnxq01id">
      <option value="">---请选择---</option>
      <option value="2026-2027-1">2026-2027-1</option>
      <option value="2025-2026-1">2025-2026-1</option>
    </select>
    <table id="dataList">
      <tr><th>序号</th><th>初修学期</th><th>获得学期</th><th>课程</th><th>成绩</th><th>学分</th><th>课程属性</th><th>课程性质</th><th>获得方式</th></tr>
      <tr>
        <td>+</td><td>1</td><td>2025-2026-1</td><td>2025-2026-1</td>
        <td>[090201X10]离散数学</td><td><a href="#">70</a></td><td>3</td>
        <td>必修</td><td>学科基础课</td><td>正常考试</td>
      </tr>
      <tr><td>&nbsp;</td></tr>
    </table>
  </body></html>`;
  let gradeForm = null;
  const app = harness(context, async (url, options) => {
    if (url.href === HOME) return response(HOME_HTML, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    if (url.pathname === '/jsxsd/kscj/cjcx_list' && options.method === 'POST') {
      gradeForm = new URLSearchParams(options.body);
      return response(gradePage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    if (url.pathname === '/jsxsd/kscj/cjcx_list') {
      return response(gradePage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const profile = await app.invoke(['--json', 'jwc', 'profile']);
  assert.deepEqual(profile.payload.data, { name: '示例学生甲', student_id: '9999700001' });

  const terms = await app.invoke(['--json', 'jwc', 'terms']);
  assert.deepEqual(terms.payload.data.terms, ['2026-2027-1', '2025-2026-1']);

  const all = await app.invoke(['--json', 'jwc', 'grades']);
  assert.equal(all.exit, 0);
  assert.equal(all.payload.data.term, 'all');
  assert.equal(all.payload.data.total, 1);
  assert.deepEqual(all.payload.data.grades[0], {
    first_term: '2025-2026-1',
    earned_term: '2025-2026-1',
    course_code: '090201X10',
    course_name: '离散数学',
    score: '70',
    credits: 3,
    attribute: '必修',
    nature: '学科基础课',
    acquire: '正常考试',
  });

  const term = await app.invoke(['--json', 'jwc', 'grades', '--term', '2025-2026-1']);
  assert.equal(term.payload.data.term, '2025-2026-1');
  assert.equal(gradeForm.get('xnxq01id'), '2025-2026-1');
});

test('jwc timetable parses the grid and filters odd/even weeks', async context => {
  const timetablePage = `<html><body>
    <select name="xnxq01id"><option value="2026-2027-2">2026-2027-2</option><option value="2026-2027-1" selected>2026-2027-1</option></select>
    <table id="kbtable">
      <tr><th></th><th>星期日</th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th></tr>
      <tr><th>1－2</th>
        <td></td>
        <td><div class="kbcontent1">软件工程<br><font title="周次(节次)">1-16(单周)</font><br></div>
            <div class="kbcontent">软件工程<br><font title="老师">王斌[教授]</font><br><font title="周次(节次)">1-16(单周)</font><br><font title="教室">B座508</font><br></div></td>
        <td></td><td></td><td></td><td></td><td></td>
      </tr>
      <tr><th>3－4</th>
        <td></td><td></td>
        <td><div class="kbcontent">机器学习<br><font title="老师">李书城</font><br><font title="周次(节次)">1-16(双周)</font><br><font title="教室">B座207</font><br></div></td>
        <td></td><td></td><td></td><td></td>
      </tr>
      <tr><th>备注</th><td colspan="7">备注内容</td></tr>
    </table>
    <table id="kbtable"><tr><td>第1周</td></tr></table>
  </body></html>`;
  let form = null;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/jsxsd/xskb/xskb_list.do') {
      if (options.method === 'POST') form = new URLSearchParams(options.body);
      return response(timetablePage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const week4 = await app.invoke(['--json', 'jwc', 'timetable', '--term', '2026-2027-1', '--week', '4']);
  assert.equal(week4.exit, 0);
  assert.equal(week4.payload.data.term, '2026-2027-1');
  assert.equal(week4.payload.data.week, 4);
  assert.equal(week4.payload.data.total, 1);
  assert.deepEqual(week4.payload.data.courses[0], {
    day: '星期二',
    start_period: 3,
    end_period: 4,
    course_name: '机器学习',
    teacher: '李书城',
    weeks: '1-16(双周)',
    classroom: 'B座207',
  });
  assert.equal(form.get('xnxq01id'), '2026-2027-1');

  const all = await app.invoke(['--json', 'jwc', 'timetable']);
  assert.equal(all.payload.data.term, '2026-2027-1');
  assert.equal(all.payload.data.total, 2);
  assert.deepEqual(all.payload.data.courses.map(course => course.course_name), ['软件工程', '机器学习']);
});

test('jwc exams resolves the default term and maps stage filters and rows', async context => {
  const queryPage = `<html><body><select id="xnxqid" name="xnxqid">
    <option value="2026-2027-2">2026-2027-2</option>
    <option value="2026-2027-1" selected>2026-2027-1</option>
  </select></body></html>`;
  const examPage = `<html><body><table>
    <tr><th>序号</th><th>考试阶段</th><th>考试场次</th><th>课程编号</th><th>课程名称</th><th>考试时间</th><th>考场</th><th>座位号</th><th>准考证号</th><th>备注说明</th><th>操作</th></tr>
    <tr>
      <td>1</td><td>期末</td><td>24级毛概</td><td>210402T10</td><td>毛泽东思想和中国特色社会主义理论体系概论</td>
      <td>2027-01-13 14:00~15:40</td><td>潇湘校区B座B座210</td><td>58</td><td></td><td></td><td>备注</td>
    </tr>
  </table></body></html>`;
  let examForm = null;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/jsxsd/xsks/xsksap_query') {
      return response(queryPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    if (url.pathname === '/jsxsd/xsks/xsksap_list') {
      examForm = new URLSearchParams(options.body);
      return response(examPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const result = await app.invoke(['--json', 'jwc', 'exams', '--stage', '期末']);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.term, '2026-2027-1');
  assert.equal(result.payload.data.stage, '期末');
  assert.equal(result.payload.data.total, 1);
  assert.deepEqual(result.payload.data.exams[0], {
    stage: '期末',
    session: '24级毛概',
    course_code: '210402T10',
    course_name: '毛泽东思想和中国特色社会主义理论体系概论',
    time: '2027-01-13 14:00~15:40',
    room: '潇湘校区B座B座210',
    seat: '58',
    ticket_no: '',
    note: '',
  });
  assert.equal(examForm.get('xnxqid'), '2026-2027-1');
  assert.equal(examForm.get('xqlb'), '3');
  assert.equal(examForm.get('xqlbmc'), '期末');
});

test('jwc grade summary distinguishes numeric weighted results from recorded credits', async context => {
  const app = harness(context, async url => {
    assert.equal(url.pathname, '/jsxsd/kscj/cjcx_list');
    const rows = [['90', '2'], ['80', '3'], ['良', '1'], ['100', '0'], ['60', '未知']];
    return response(`<table id="dataList">${rows.map(([score, credits]) => `
      <tr><td>+</td><td></td><td>2026-2027-1</td><td>2026-2027-1</td>
      <td>[EXAMPLE]示例课程</td><td>${score}</td><td>${credits}</td><td></td><td></td><td></td></tr>`).join('')}</table>`);
  });
  const result = await app.invoke(['--json', 'jwc', 'grade-summary', '--term', '2026-2027-1']);
  assert.equal(result.exit, 0);
  assert.deepEqual(result.payload.data, {
    term: '2026-2027-1', total: 5, grade_counts: { numeric: 4, other: 1, weighted: 2 },
    credits_in_records: 6, weighted_credits: 5, weighted_average: 84, basis: 'numeric_scores_weighted_by_credits',
  });
});

test('jwc exports private exam times as UTC calendar events without overwriting', async context => {
  const app = harness(context, async url => {
    assert.equal(url.pathname, '/jsxsd/xsks/xsksap_list');
    return response(`<table><tr><th>课程名称</th><th>考试时间</th><th>考场</th><th>座位号</th><th>准考证号</th></tr>
      <tr><td>示例,课程</td><td>2027-01-13 14:00~15:40</td><td>示例;教室</td><td>private-seat</td><td>private-ticket</td></tr>
      <tr><td>示例待定考试</td><td>待定</td></tr>
      <tr><td>示例无效考试</td><td>2027-02-30 14:00~15:40</td></tr></table>`);
  });
  const filename = path.join(app.directory, 'exam.ics');
  const args = ['--json', 'jwc', 'exams', '--term', '2026-2027-1', '--ics', filename];
  const result = await app.invoke(args);
  assert.equal(result.exit, 0);
  assert.equal(result.payload.data.calendar.exported, 1);
  assert.equal(result.payload.data.calendar.skipped.length, 2);
  const calendar = fs.readFileSync(filename, 'utf8');
  assert.match(calendar, /DTSTART:20270113T060000Z\r\nDTEND:20270113T074000Z\r\n/);
  assert.match(calendar, /SUMMARY:示例\\,课程/);
  assert.match(calendar, /LOCATION:示例\\;教室/);
  assert.doesNotMatch(calendar, /private-seat|private-ticket/);
  assert.ok(calendar.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
  const repeated = await app.invoke(args);
  assert.equal(repeated.payload.error.code, 'OUTPUT_EXISTS');
  assert.equal(fs.readFileSync(filename, 'utf8'), calendar);
});

const EVAL_BATCH = '/jsxsd/xspj/xspj_list.do?pj0502id=batch-fixture&xnxq01id=2026-2027-1';
const EVAL_EDIT = '/jsxsd/xspj/xspj_edit.do?pj0502id=batch-fixture&jx0404id=lesson-fixture&jx02id=teacher-fixture';
const EVAL_FIND_HTML = `<table>
  <tr><th>学年学期</th><th>评价分类</th><th>评价批次</th><th>开始时间</th><th>结束时间</th><th>操作</th></tr>
  <tr><td>2026-2027-1</td><td>学生评价</td><td>示例批次</td><td>2026-01-01</td><td>2026-01-31</td>
  <td><a href="${EVAL_BATCH}">进入评价</a></td></tr></table>`;
const EVAL_EDIT_HTML = `<form method="post" action="xspj_save.do" name="form1">
  <input type="hidden" name="pj0502id" value="batch-fixture"/>
  <input type="hidden" name="jx0404id" value="lesson-fixture"/>
  <input type="hidden" name="jx02id" value="teacher-fixture"/>
  <input type="hidden" name="token" value="private-fixture"/>
  <table id="table1"><tr><td>示例评价指标</td><td>
    <label><input type="radio" name="score_fixture" value="sample-1" checked>示例选项一</label>
    <label><input type="radio" name="score_fixture" value="sample-2">示例选项二</label>
  </td></tr></table><textarea name="jynr"></textarea></form>`;

function evaluationFixture(context, { initial = 'new', multi = false, form = EVAL_EDIT_HTML, failedWrite = false, unchanged = false } = {}) {
  let status = initial;
  return harness(context, async (url, options) => {
    if (url.pathname.endsWith('/xspj_find.do')) return response(EVAL_FIND_HTML);
    if (url.pathname.endsWith('/xspj_list.do')) {
      assert.equal(url.pathname + url.search, EVAL_BATCH);
      return response(`<form id="form1" method="post" action="pltj_save.do">
        <input type="hidden" name="pj0502id" value="batch-fixture"/>
        <table id="dataList"><tr><th>课程名称</th><th>授课教师</th><th>是否评价</th><th>是否提交</th><th>操作</th></tr>
        <tr><td>示例课程</td><td>示例教师</td><td>${status === 'new' ? '否' : '是'}</td><td>${status === 'submitted' ? '是' : '否'}</td>
        <td><a href="javascript:window.open('${EVAL_EDIT}',1000,700);">评价</a></td></tr></table>
        ${multi ? '共2页' : '共1页'}</form>`);
    }
    if (url.pathname.endsWith('/xspj_edit.do')) {
      assert.equal(url.pathname + url.search, EVAL_EDIT);
      return response(form);
    }
    if (url.pathname.endsWith('/xspj_save.do')) {
      assert.equal(options.method, 'POST');
      assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), {
        pj0502id: 'batch-fixture', jx0404id: 'lesson-fixture', jx02id: 'teacher-fixture',
        token: 'private-fixture', score_fixture: 'sample-2', jynr: '示例评语',
      });
      if (failedWrite) throw new Error('mock transport failure');
      if (!unchanged) status = 'evaluated';
      return response('写入响应不能代替读回核验');
    }
    if (url.pathname.endsWith('/pltj_save.do')) {
      assert.equal(options.method, 'POST');
      assert.equal(new URLSearchParams(options.body).get('pj0502id'), 'batch-fixture');
      if (!unchanged) status = 'submitted';
      return response('写入响应不能代替读回核验');
    }
    assert.fail('Unexpected mock route');
  });
}

function evaluationFile(app, answers = { answers: { score_fixture: 'sample-2' }, comment: '示例评语' }) {
  const filename = path.join(app.directory, 'answers.json');
  fs.writeFileSync(filename, JSON.stringify(answers), { mode: 0o600 });
  return ['--json', 'jwc', 'evaluation', 'answer', 'batch-fixture', 'lesson-fixture:teacher-fixture', '--answers', filename];
}

test('jwc evaluation fills explicit answers and separately submits the verified batch', async context => {
  const app = evaluationFixture(context);
  const batch = await app.invoke(['--json', 'jwc', 'evaluations']);
  assert.equal(batch.payload.data.evaluations[0].id, 'batch-fixture');
  const course = await app.invoke(['--json', 'jwc', 'evaluation', 'courses', 'batch-fixture']);
  assert.equal(course.payload.data.courses[0].submitted, false);
  const detail = await app.invoke(['--json', 'jwc', 'evaluation', 'show', 'batch-fixture', 'lesson-fixture:teacher-fixture']);
  assert.equal(detail.exit, 0);
  assert.equal(detail.payload.data.questions[0].choices[1].value, 'sample-2');
  assert.doesNotMatch(JSON.stringify(detail.payload), /private-fixture|xspj_edit/);
  const args = evaluationFile(app);
  const preview = await app.invoke([...args, '--dry-run']);
  assert.equal(preview.payload.data.choices[0].answer, '示例选项二');
  const missingConfirmation = await app.invoke(args);
  assert.equal(missingConfirmation.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.ok(app.requests.every(request => request.options.method === 'GET'));
  const answered = await app.invoke([...args, '--yes']);
  assert.equal(answered.exit, 0);
  assert.equal(answered.payload.data.course.evaluated, true);
  assert.equal(answered.payload.data.course.submitted, false);
  assert.doesNotMatch(JSON.stringify(answered.payload), /private-fixture|示例评语/);
  const submitArgs = ['--json', 'jwc', 'evaluation', 'submit', 'batch-fixture'];
  const submitPreview = await app.invoke([...submitArgs, '--dry-run']);
  assert.equal(submitPreview.payload.data.pending.length, 1);
  const missingBatchConfirmation = await app.invoke(submitArgs);
  assert.equal(missingBatchConfirmation.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 1);
  const submitted = await app.invoke([...submitArgs, '--yes']);
  assert.equal(submitted.payload.data.submitted, 1);
  assert.equal(submitted.payload.data.verified, true);
  const again = await app.invoke([...submitArgs, '--yes']);
  assert.equal(again.payload.error.code, 'JWC_ACTION_REJECTED');
  assert.deepEqual(app.requests.filter(request => request.options.method === 'POST').map(request => request.url.pathname),
    ['/jsxsd/xspj/xspj_save.do', '/jsxsd/xspj/pltj_save.do']);
});

test('jwc evaluation rejects incomplete forms and unsafe actions before any write', async context => {
  const invalid = evaluationFixture(context);
  const invalidResult = await invalid.invoke([...evaluationFile(invalid, { answers: {} }), '--yes']);
  assert.equal(invalidResult.payload.error.code, 'INVALID_INPUT');
  assert.ok(invalid.requests.every(request => request.options.method === 'GET'));
  for (const form of [
    EVAL_EDIT_HTML.replace('xspj_save.do', 'https://example.test/jsxsd/xspj/xspj_save.do'),
    EVAL_EDIT_HTML.replace('value="teacher-fixture"', 'value="wrong-fixture"'),
  ]) {
    const app = evaluationFixture(context, { form });
    const result = await app.invoke([...evaluationFile(app), '--yes']);
    assert.equal(result.payload.error.code, 'UPSTREAM_RESPONSE');
    assert.ok(app.requests.every(request => request.options.method === 'GET'));
  }
  for (const app of [evaluationFixture(context), evaluationFixture(context, { initial: 'evaluated', multi: true })]) {
    const result = await app.invoke(['--json', 'jwc', 'evaluation', 'submit', 'batch-fixture', '--yes']);
    assert.equal(result.payload.error.code, 'JWC_ACTION_REJECTED');
    assert.ok(app.requests.every(request => request.options.method === 'GET'));
  }
});

test('jwc evaluation does not retry when a write or its verification is uncertain', async context => {
  for (const settings of [{ failedWrite: true }, { unchanged: true }]) {
    const app = evaluationFixture(context, settings);
    const result = await app.invoke([...evaluationFile(app), '--yes']);
    assert.deepEqual(result.payload.error.details, {
      stage: 'answer', batch_id: 'batch-fixture', course_id: 'lesson-fixture:teacher-fixture',
    });
    assert.equal(result.payload.error.code, 'JWC_EVALUATION_UNCONFIRMED');
    assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 1);
  }
  const app = evaluationFixture(context, { initial: 'evaluated', unchanged: true });
  const result = await app.invoke(['--json', 'jwc', 'evaluation', 'submit', 'batch-fixture', '--yes']);
  assert.equal(result.payload.error.code, 'JWC_EVALUATION_UNCONFIRMED');
  assert.deepEqual(result.payload.error.details, { stage: 'submit', batch_id: 'batch-fixture' });
  assert.equal(app.requests.filter(request => request.options.method === 'POST').length, 1);
});

test('jwc login pages map to AUTH_EXPIRED instead of leaking HTML', async context => {
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/jsxsd/kscj/cjcx_list') {
      return response('<html><title>教务系统</title><input id="userAccount"><input id="userPassword"></html>', {
        headers: { 'Content-Type': 'text/html' },
      });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const result = await app.invoke(['--json', 'jwc', 'grades']);
  assert.equal(result.exit, 4);
  assert.equal(result.payload.error.code, 'AUTH_EXPIRED');
  assert.doesNotMatch(result.stdout, /userAccount/);
});

test('jwc card, courses and calendar parse academic HTML pages', async context => {
  const cardPage = `<html><body><table>
    <tr><td colspan="8">学&nbsp;&nbsp;籍&nbsp;&nbsp;卡&nbsp;&nbsp;片</td></tr>
    <tr><td>院系：示例学院 专业：示例专业</td><td>学制：4</td><td>班级：样例班01</td><td>学号：9999700001</td></tr>
    <tr><td>姓名</td><td>示例学生甲</td><td>性别</td><td>男</td><td>姓名拼音</td><td>ShiLiJia</td><td></td></tr>
    <tr><td>学习及工作简历</td></tr>
    <tr><td>姓名</td><td>父亲</td><td>工作单位</td><td>单位</td></tr>
  </table></body></html>`;
  const coursesPage = `<html><body>
    <select name="xnxq01id"><option value="2026-2027-2">2026-2027-2</option><option value="2026-2027-1" selected>2026-2027-1</option></select>
    <table>
      <tr><th>课程编码</th><th>课程名称</th><th>授课教师</th><th>教学班名称</th><th>上课时间地点</th><th>教学校区</th><th>选课性质</th></tr>
      <tr><td>090218Z10</td><td>软件工程</td><td>王斌</td><td>计算机2405-09</td><td>星期四0506节,B座508</td><td>潇湘校区</td><td>正常</td></tr>
    </table></body></html>`;
  const calendarPage = `<html><body>
    <select name="xnxq01id"><option value="2026-2027-1" selected>2026-2027-1</option></select>
    <table>
      <tr><th></th><th>星期日</th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th><th>备注</th></tr>
      <tr>
        <td>1</td>
        <td title="2026年09月06">09月06日</td><td title="2026年09月07">07</td><td title="2026年09月08">08</td>
        <td title="2026年09月09">09</td><td title="2026年09月10">10</td><td title="2026年09月11">11</td>
        <td title="2026年09月12">09月12日</td><td></td>
      </tr>
    </table></body></html>`;
  let coursesForm = null;
  let calendarForm = null;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/jsxsd/grxx/xsxx') return response(cardPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    if (url.pathname === '/jsxsd/xsxk/xkjg_list') {
      if (options.method === 'POST') coursesForm = new URLSearchParams(options.body);
      return response(coursesPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    if (url.pathname === '/jsxsd/jxzl/jxzl_query') {
      if (options.method === 'POST') calendarForm = new URLSearchParams(options.body);
      return response(calendarPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const card = await app.invoke(['--json', 'jwc', 'card']);
  assert.equal(card.exit, 0);
  assert.equal(card.payload.data.name, '示例学生甲');
  assert.equal(card.payload.data.student_id, '9999700001');
  assert.equal(card.payload.data.department, '示例学院');
  assert.equal(card.payload.data.major, '示例专业');
  assert.equal(card.payload.data.class_name, '样例班01');
  assert.ok(card.payload.data.fields.some(field => field.label === '性别' && field.value === '男'));

  const courses = await app.invoke(['--json', 'jwc', 'courses', '--term', '2026-2027-1']);
  assert.equal(courses.exit, 0);
  assert.equal(coursesForm.get('xnxq01id'), '2026-2027-1');
  assert.equal(courses.payload.data.total, 1);
  assert.equal(courses.payload.data.courses[0].course_name, '软件工程');

  const calendar = await app.invoke(['--json', 'jwc', 'calendar', '--term', '2026-2027-1']);
  assert.equal(calendar.exit, 0);
  assert.equal(calendarForm.get('xnxq01id'), '2026-2027-1');
  assert.equal(calendar.payload.data.total, 1);
  assert.equal(calendar.payload.data.weeks[0].days[0].date, '2026-09-06');
  assert.equal(calendar.payload.data.weeks[0].days[6].date, '2026-09-12');
});

test('jwc notices and notice detail parse links and metadata', async context => {
  const listPage = `<html><body><table>
    <tr><th>序号</th><th>标题</th><th>类别</th><th>发送人</th><th>发送时间</th><th>操作</th></tr>
    <tr>
      <td>1</td><td>关于考试安排的通知</td><td>教务通知</td><td>本科生院</td><td>2026-11-13 20:27:59</td>
      <td><a href="javascript:JsMod('/jsxsd/ggly/ggly_show?ggid=CBE1B6A1E77B4163BF05B30ED12FD41B',900,450);">查看</a></td>
    </tr>
  </table></body></html>`;
  const detailPage = `<html><body><table>
    <tr><td>关于考试安排的通知</td></tr>
    <tr><td><p><a href="https://example.csu.edu.cn/notice">查看详情</a></p></td></tr>
    <tr><td>发布类别：教务通知<br>发&nbsp;布&nbsp;人：本科生院<br>发布时间：2026-11-13 20:27:59<br>有&nbsp;效&nbsp;期：2026-10-29 00:00至2026-12-31 00:00</td></tr>
  </table></body></html>`;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/jsxsd/ggly/ysgg_query') return response(listPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    if (url.pathname === '/jsxsd/ggly/ggly_show') {
      assert.equal(url.searchParams.get('ggid'), 'CBE1B6A1E77B4163BF05B30ED12FD41B');
      return response(detailPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const listed = await app.invoke(['--json', 'jwc', 'notices', '--limit', '10']);
  assert.equal(listed.exit, 0);
  assert.equal(listed.payload.data.total, 1);
  assert.equal(listed.payload.data.notices[0].id, 'CBE1B6A1E77B4163BF05B30ED12FD41B');
  assert.equal(listed.payload.data.notices[0].title, '关于考试安排的通知');

  const detail = await app.invoke(['--json', 'jwc', 'notice', 'CBE1B6A1E77B4163BF05B30ED12FD41B']);
  assert.equal(detail.exit, 0);
  assert.equal(detail.payload.data.title, '关于考试安排的通知');
  assert.equal(detail.payload.data.category, '教务通知');
  assert.equal(detail.payload.data.publisher, '本科生院');
  assert.equal(detail.payload.data.published_at, '2026-11-13 20:27:59');
  assert.match(detail.payload.data.valid_period, /2026-10-29/);
  assert.deepEqual(detail.payload.data.links, [{ text: '查看详情', url: 'https://example.csu.edu.cn/notice' }]);
});

test('jwc program parses td headers, credit rules and course filters', async context => {
  const programPage = `<html><body>
    <table><caption>示例专业专业本科培养方案</caption></table>
    <p>四、毕业学分要求 最低修满 165.0 学分</p>
    <table>
      <tr>
        <td colspan="2">课程类别</td><td>课程编号</td><td>课程名称</td><td>课程属性</td>
        <td>学分</td><td>总学时(周)</td><td>开课学期</td><td>学分要求</td>
      </tr>
      <tr>
        <td>专业教育课程</td><td>专业核心课</td><td>090208Z10</td><td>编译原理</td><td>必修</td>
        <td>3</td><td>48</td><td>5</td><td>必修37学分</td>
      </tr>
      <tr>
        <td>通识教育课程</td><td>思政类</td><td>210103T10</td><td>思想道德与法治</td><td>必修</td>
        <td>3</td><td>48</td><td>1</td><td>必修20学分</td>
      </tr>
      <tr><td>通识教育课程</td><td>文化素质类学分</td><td>选修不少于6学分</td><td>6学分</td></tr>
    </table>
  </body></html>`;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/jsxsd/pyfa/pyfazd_query') return response(programPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const all = await app.invoke(['--json', 'jwc', 'program']);
  assert.equal(all.exit, 0);
  assert.equal(all.payload.data.title, '示例专业专业本科培养方案');
  assert.equal(all.payload.data.min_credits, 165);
  assert.equal(all.payload.data.requirements.length, 1);
  assert.equal(all.payload.data.requirements[0].item, '文化素质类学分');
  assert.equal(all.payload.data.total, 2);
  assert.equal(all.payload.data.courses[0].course_name, '编译原理');

  const filtered = await app.invoke(['--json', 'jwc', 'program', '--category', '核心']);
  assert.equal(filtered.payload.data.filter, '核心');
  assert.equal(filtered.payload.data.total, 1);
  assert.equal(filtered.payload.data.courses[0].course_name, '编译原理');
});

test('jwc remaining read-only list pages normalize rows', async context => {
  const table = (headers, row) => `<html><body><table><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr>${row ? `<tr>${row.map(v => `<td>${v}</td>`).join('')}</tr>` : ''}</table></body></html>`;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/jsxsd/xsxk/xklc_list') {
      return response(table(['学年学期', '选课名称', '选课开始时间', '选课结束时间', '操作'], ['2026-2027-1', '正选', '2026-09-01', '2026-09-05', '进入']), { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/xspj/xspj_find.do') {
      return response(table(['序号', '学年学期', '评价分类', '评价批次', '开始时间', '结束时间', '操作'], ['1', '2026-2027-1', '学生评价', '期末评教', '2027-01-01', '2027-01-10', '评价']), { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/xsxj/xsyjxx.do') {
      return response(table(['序号', '预警学期', '预警名称', '预警条件', '处理结果', '提示信息', '对象名称', '实际值'], ['1', '2026-2027-1', '学分预警', '低于10学分', '已处理', '提示', '学分', '8']), { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/xsxj/xsydxx.do') {
      return response(table(['', '原班级', '原学籍', '新学院', '新专业', '新班级', '新学籍', '新状态', '异动类别', '终审状态', '操作'], ['', '计算机2401', '在读', '示例学院', '示例专业', '计算机2402', '在读', '正常', '专业调整', '通过', '查看']), { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/gwjlsgl/jlxm_find.do') {
      return response(table(['序号', '学年学期', '项目编号', '项目名称', '项目类别', '学校', '状态', '操作'], ['1', '2026-2027-1', 'P01', '交换项目', '交流', '某大学', '已报名', '查看']), { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/xskyxl/tokyxlNd.do') {
      return response('<html><body><select name="nd"><option value="">--请选择--</option><option value="2026">2026</option></select></body></html>', { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/xskyxl/kfxm_list.do') {
      return response(table(['项目负责人', '项目申报年度', '项目名称', '可接受人数', '剩余容量', '志愿', '操作'], ['张老师', '2026', '示例科研项目', '3', '2', '第一志愿', '查看']), { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/bysj/xsxt.do') {
      return response(table(['年度', '设计(论文)题目', '院系', '指导老师', '职称', '是否选中', '已选人数', '第几志愿', '操作'], ['2027', '示例课题', '示例学院', '王老师', '教授', '是', '1', '第一志愿', '查看']), { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/bysj/xsxt1.do') return response(table(['年度', '设计(论文)题目', '院系', '指导老师', '职称', '是否选中', '已选人数', '操作']), { headers: { 'Content-Type': 'text/html' } });
    if (url.pathname === '/jsxsd/bysj/bydbcj.do') return response(table(['届别', '设计(论文)题目', '指导老师', '指导老师评定成绩', '评阅人评定成绩', '答辩总评成绩', '最终评定成绩']), { headers: { 'Content-Type': 'text/html' } });
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const selections = await app.invoke(['--json', 'jwc', 'selections']);
  assert.equal(selections.payload.data.total, 1);
  assert.equal(selections.payload.data.rounds[0].name, '正选');
  const evaluations = await app.invoke(['--json', 'jwc', 'evaluations']);
  assert.equal(evaluations.payload.data.evaluations[0].batch, '期末评教');
  const warnings = await app.invoke(['--json', 'jwc', 'warnings']);
  assert.equal(warnings.payload.data.warnings[0].name, '学分预警');
  const records = await app.invoke(['--json', 'jwc', 'records']);
  assert.equal(records.payload.data.records[0].change_type, '专业调整');
  const exchange = await app.invoke(['--json', 'jwc', 'exchange']);
  assert.equal(exchange.payload.data.projects[0].project_name, '交换项目');
  const research = await app.invoke(['--json', 'jwc', 'research']);
  assert.deepEqual(research.payload.data.years, ['2026']);
  assert.equal(research.payload.data.projects[0].name, '示例科研项目');
  const thesis = await app.invoke(['--json', 'jwc', 'thesis']);
  assert.equal(thesis.payload.data.topics.total, 1);
  assert.equal(thesis.payload.data.topics.items[0].title, '示例课题');
  assert.equal(thesis.payload.data.selected.total, 0);
  assert.equal(thesis.payload.data.scores.total, 0);
});

test('weekActive understands CSU week expressions including mixed parities', () => {
  const mixed = '3,5,7,9,11,13,15(单周)1(单周)8(周)14(周)';
  assert.equal(weekActive(mixed, 1), true);
  assert.equal(weekActive(mixed, 2), false);
  assert.equal(weekActive(mixed, 3), true);
  assert.equal(weekActive(mixed, 8), true);
  assert.equal(weekActive(mixed, 14), true);
  assert.equal(weekActive(mixed, 15), true);
  assert.equal(weekActive(mixed, 16), false);
  assert.equal(weekActive('1-5,7-16(周)', 6), false);
  assert.equal(weekActive('1-5,7-16(周)', 7), true);
  assert.equal(weekActive('1-16(双周)', 4), true);
  assert.equal(weekActive('1-16(双周)', 5), false);
});

test('jwc gxh lists and records parse DataTables payloads', async context => {
  const app = harness(context, async (url, options) => {
    if (options.method === 'POST' && url.pathname === '/jsxsd/gxhxsxk/xsxklist') {
      assert.equal(url.searchParams.get('xnxq01id'), '2026-2027-1');
      assert.equal(url.searchParams.get('xklx'), '4');
      return response(JSON.stringify({
        aaData: [{
          kch: '090270Z11', kcmc: '信息安全实验课程二', kcxzmc: '集中实践环节', ktmc: '信安2403',
          skls: '陈壮', sksj: '', skdd: '', xqmc: '潇湘校区', syl: 4, xxrs: 24,
          jx0404id: '202620271015243', sfqx: '0',
        }],
        iTotalRecords: 225, iTotalDisplayRecords: 225,
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (options.method === 'POST' && url.pathname === '/jsxsd/gxhxsxk/xstklist') {
      assert.equal(url.searchParams.get('xklx'), '1');
      return response(JSON.stringify({
        aaData: [{
          kch: '210502T10', kcmc: '形势与政策', ktmc: '计算机2404-06', skls: '周杰',
          sksj: '7,11周 星期四 7-8节', skdd: 'C座503', xqmc: '潇湘校区',
          jx0501id: '50912B36695FFE77E06303011EAC3BB8', jx0404id: '202620271005012',
        }],
        iTotalRecords: 4,
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (options.method === 'POST' && url.pathname === '/jsxsd/gxhxsxk/xsxkcllist') {
      return response(JSON.stringify({
        aaData: [{
          kch: '090218Z10', kcmc: '软件工程', ktmc: '计算机2405-09', skls: '王斌',
          sksj: '星期四0506节', skdd: 'B座508', xqmc: '潇湘校区',
          jx0404id: '202620271005030', sfqx: '1', sfyx: '0', shzt: '',
        }],
        iTotalRecords: 1,
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const list = await app.invoke(['--json', 'jwc', 'gxh', 'list', '--kind', '4', '--term', '2026-2027-1']);
  assert.equal(list.exit, 0);
  assert.equal(list.payload.data.total, 225);
  assert.equal(list.payload.data.courses[0].course_id, '202620271015243');
  assert.equal(list.payload.data.courses[0].can_apply, true);

  const dropList = await app.invoke(['--json', 'jwc', 'gxh', 'drop-list', '--term', '2026-2027-1']);
  assert.equal(dropList.payload.data.courses[0].drop_id, '50912B36695FFE77E06303011EAC3BB8');

  const records = await app.invoke(['--json', 'jwc', 'gxh', 'records', '--term', '2026-2027-1']);
  assert.equal(records.payload.data.records[0].can_cancel, true);
  assert.equal(records.payload.data.records[0].selected, false);
});

test('jwc gxh write actions require confirmation and call the expected endpoints', async context => {
  const calls = [];
  const app = harness(context, async (url, options) => {
    calls.push({ path: url.pathname, params: Object.fromEntries(url.searchParams) });
    if (url.pathname === '/jsxsd/gxhxsxk/gxhxk_xk') {
      assert.equal(url.searchParams.get('jx0404id'), '202620271015243');
      assert.equal(url.searchParams.get('xnxq01id'), '2026-2027-1');
      assert.equal(url.searchParams.get('xklx'), '4');
      assert.equal(url.searchParams.get('sqly'), '测试理由');
      return response(JSON.stringify({ success: true, message: '申请选课成功！' }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/jsxsd/gxhxsxk/gxhxk_xksq') {
      return response(JSON.stringify({ success: true, message: '已取消申请' }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/jsxsd/gxhxsxk/gxhxk_tk') {
      assert.equal(url.searchParams.get('jx0501id'), '50912B36695FFE77E06303011EAC3BB8');
      assert.equal(url.searchParams.get('xklx'), '1');
      return response(JSON.stringify({ success: true, message: '申请退课成功！' }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/jsxsd/gxhxsxk/gxhxk_tksq') {
      return response(JSON.stringify({ success: true, message: '已取消退课申请' }), { headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const dry = await app.invoke(['--json', 'jwc', 'gxh', 'apply', '202620271015243', '--term', '2026-2027-1', '--reason', '测试理由', '--dry-run']);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(calls.length, 0);

  const blocked = await app.invoke(['--json', 'jwc', 'gxh', 'apply', '202620271015243', '--term', '2026-2027-1', '--reason', '测试理由']);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(calls.length, 0);

  const applied = await app.invoke(['--json', 'jwc', 'gxh', 'apply', '202620271015243', '--term', '2026-2027-1', '--reason', '测试理由', '--yes']);
  assert.equal(applied.exit, 0);
  assert.equal(applied.payload.data.applied, true);

  const cancelled = await app.invoke(['--json', 'jwc', 'gxh', 'cancel', '202620271015243', '--term', '2026-2027-1', '--yes']);
  assert.equal(cancelled.exit, 0);
  assert.equal(cancelled.payload.data.cancelled, true);

  const dropped = await app.invoke(['--json', 'jwc', 'gxh', 'drop', '50912B36695FFE77E06303011EAC3BB8', '--term', '2026-2027-1', '--yes']);
  assert.equal(dropped.exit, 0);
  assert.equal(dropped.payload.data.dropped, true);

  const cancelDrop = await app.invoke(['--json', 'jwc', 'gxh', 'cancel-drop', '50912B36695FFE77E06303011EAC3BB8', '--term', '2026-2027-1', '--yes']);
  assert.equal(cancelDrop.exit, 0);
  assert.equal(cancelDrop.payload.data.cancelled, true);
});

test('jwc defer apply uploads the proof form and cancel calls the cancel URL', async context => {
  const directory = tempDirectory(context);
  const proofPath = path.join(directory, 'proof.png');
  fs.writeFileSync(proofPath, Buffer.from('89504e470d0a1a0a', 'hex'));
  const listPage = `<html><body><b>学年学期:2026-2027-1</b><table>
    <tr><th>序号</th><th>课程编号</th><th>课程名称</th><th>学时</th><th>学分</th><th>考试方式</th><th>成绩标识</th><th>缓考原因</th><th>审核状态</th><th>申请时间</th><th>操作</th></tr>
    <tr>
      <td>1</td><td>660004T11</td><td>体育课外测试（一）</td><td>3</td><td>0.2</td><td>考试</td><td></td><td></td><td></td><td></td>
      <td><a href="javascript:void(0)" onclick="hksjkz('/jsxsd/view/cjgl/hksq_add.jsp?cj0704id=ABC&jx02id=001&xnxqmc=2026-2027-1',400,400,1);">[申请]</a></td>
    </tr>
    <tr>
      <td>2</td><td>090218Z10</td><td>软件工程</td><td>48</td><td>3</td><td>考试</td><td></td><td>因伤病</td><td>待审核</td><td>2026-12-01</td>
      <td><a href="javascript:void(0)" onclick="hksq_cancel('/jsxsd/kscj/hksq_cancel?id=XYZ');">撤消</a></td>
    </tr>
  </table></body></html>`;
  const addPage = `<html><body><form action="/jsxsd/kscj/hksq_add_save" enctype="multipart/form-data" method="post" name="Form1">
    <input type="hidden" name="cj0704id" value="ABC"><input type="hidden" name="jx02id" value="001">
    <input type="hidden" name="xnxq01id" value="2026-2027-1"><input type="hidden" name="type" value="">
    <input type="hidden" name="cj0704hkid" value="">
    <input type="file" name="fjzm">
    <select name="hkly"><option value="">---请选择---</option><option value="因伤病">因伤病</option><option value="考试冲突">考试冲突</option></select>
    <textarea name="hkyy"></textarea><input name="lxfs">
  </form></body></html>`;
  let uploadBody = null;
  let cancelCalled = false;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/jsxsd/kscj/hksq_list') return response(listPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    if (url.pathname === '/jsxsd/view/cjgl/hksq_add.jsp') return response(addPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    if (url.pathname === '/jsxsd/kscj/hksq_add_save') {
      uploadBody = options.body;
      assert.ok(options.body instanceof FormData);
      assert.equal(options.body.get('cj0704id'), 'ABC');
      assert.equal(options.body.get('hkly'), '因伤病');
      assert.equal(options.body.get('hkyy'), '发烧就医');
      assert.equal(options.body.get('lxfs'), '14000000101');
      assert.ok(options.body.get('fjzm'));
      return response("<script>alert('申请成功');</script>", { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jsxsd/kscj/hksq_cancel') {
      cancelCalled = true;
      assert.equal(url.searchParams.get('id'), 'XYZ');
      return response("<script>alert('撤消成功');</script>", { headers: { 'Content-Type': 'text/html' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const list = await app.invoke(['--json', 'jwc', 'defer', 'list']);
  assert.equal(list.payload.data.total, 2);
  assert.equal(list.payload.data.courses[0].apply_available, true);
  assert.equal(list.payload.data.courses[1].cancel_available, true);

  const dry = await app.invoke([
    '--json', 'jwc', 'defer', 'apply', '--course-code', '660004T11', '--reason', '因伤病',
    '--detail', '发烧就医', '--phone', '14000000101', '--proof', proofPath, '--dry-run',
  ]);
  assert.equal(dry.payload.data.dry_run, true);

  const blocked = await app.invoke([
    '--json', 'jwc', 'defer', 'apply', '--course-code', '660004T11', '--reason', '因伤病',
    '--detail', '发烧就医', '--phone', '14000000101', '--proof', proofPath,
  ]);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');

  const applied = await app.invoke([
    '--json', 'jwc', 'defer', 'apply', '--course-code', '660004T11', '--reason', '因伤病',
    '--detail', '发烧就医', '--phone', '14000000101', '--proof', proofPath, '--yes',
  ]);
  assert.equal(applied.exit, 0);
  assert.equal(applied.payload.data.submitted, true);
  assert.ok(uploadBody);

  const cancelled = await app.invoke(['--json', 'jwc', 'defer', 'cancel', '--course-code', '090218Z10', '--yes']);
  assert.equal(cancelled.exit, 0);
  assert.equal(cancelled.payload.data.cancelled, true);
  assert.equal(cancelCalled, true);
});

test('jwc retake apply and drop call the expected endpoints and enforce payment rules', async context => {
  const listPage = `<html><body><table>
    <tr><th>序号</th><th>课程名称</th><th>学时</th><th>学分</th><th>替代课程编号</th><th>替代课程名称</th><th>替代课程学时</th><th>替代课程学分</th><th>是否选课</th><th>上课地点</th><th>上课时间</th><th>上课教师</th><th>操作</th></tr>
    <tr>
      <td>1</td><td>高等数学</td><td>64</td><td>4</td><td>C1</td><td>高等数学</td><td>64</td><td>4</td><td>未报名</td><td>B座101</td><td>星期一</td><td>张老师</td>
      <td><a href="javascript:void(0)" onclick="bkbm_bm('ID1','2026-2027-1','C1');">报名</a></td>
    </tr>
    <tr>
      <td>2</td><td>线性代数</td><td>48</td><td>3</td><td>C2</td><td>线性代数</td><td>48</td><td>3</td><td>已报名</td><td>B座102</td><td>星期二</td><td>李老师</td>
      <td><a href="javascript:void(0)" onclick="bkbm_xk_cancel('ID2','0');">退课</a></td>
    </tr>
    <tr>
      <td>3</td><td>已缴费课程</td><td>32</td><td>2</td><td>C3</td><td>已缴费课程</td><td>32</td><td>2</td><td>已报名</td><td>B座103</td><td>星期三</td><td>王老师</td>
      <td><a href="javascript:void(0)" onclick="bkbm_xk_cancel('ID3','1');">退课</a></td>
    </tr>
  </table></body></html>`;
  const calls = [];
  const app = harness(context, async (url, options) => {
    calls.push({ path: url.pathname, params: Object.fromEntries(url.searchParams) });
    if (url.pathname === '/jsxsd/kscj/cxbmxk_query') return response(listPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    if (url.pathname === '/jsxsd/kscj/checkCt_ajax') {
      assert.equal(url.searchParams.get('cj0721id'), 'ID2');
      return response('0', { headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.pathname === '/jsxsd/kscj/cxbmxk_bm_save') {
      if (url.searchParams.get('operate') === 'bm') {
        assert.equal(url.searchParams.get('id'), 'ID1');
        assert.equal(url.searchParams.get('xnxq01id'), '2026-2027-1');
        assert.equal(url.searchParams.get('cj0708id'), 'C1');
        return response("<script>alert('报名成功');</script>", { headers: { 'Content-Type': 'text/html' } });
      }
      assert.equal(url.searchParams.get('operate'), 'qx');
      assert.equal(url.searchParams.get('id'), 'ID2');
      return response("<script>alert('退课成功');</script>", { headers: { 'Content-Type': 'text/html' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const list = await app.invoke(['--json', 'jwc', 'retake', 'list']);
  assert.equal(list.payload.data.total, 3);
  assert.equal(list.payload.data.courses[0].apply_available, true);
  assert.equal(list.payload.data.courses[1].drop_available, true);

  const dry = await app.invoke(['--json', 'jwc', 'retake', 'apply', '1', '--dry-run']);
  assert.equal(dry.payload.data.dry_run, true);
  assert.equal(calls.length, 1); // only the list request

  const blocked = await app.invoke(['--json', 'jwc', 'retake', 'apply', '1']);
  assert.equal(blocked.exit, 2);
  assert.equal(blocked.payload.error.code, 'CONFIRMATION_REQUIRED');

  const applied = await app.invoke(['--json', 'jwc', 'retake', 'apply', '1', '--yes']);
  assert.equal(applied.exit, 0);
  assert.equal(applied.payload.data.submitted, true);

  const dropped = await app.invoke(['--json', 'jwc', 'retake', 'drop', '2', '--yes']);
  assert.equal(dropped.exit, 0);
  assert.equal(dropped.payload.data.dropped, true);

  const paid = await app.invoke(['--json', 'jwc', 'retake', 'drop', '3', '--yes']);
  assert.equal(paid.exit, 4);
  assert.equal(paid.payload.error.code, 'JWC_ACTION_REJECTED');
  assert.match(paid.payload.error.message, /已缴费/);
});

test('jwc classes and class-timetable parse other classes with week filtering', async context => {
  const classList = "[{xx04id:'C313A00851A44C469134FC488F969215',bj:'样例班01'},{xx04id:'F98F0779A67947B2A9E0813ABE90AB27',bj:'计算机2405'}]";
  const gridPage = `<html><body><table>
    <tr><th></th><th>星期日</th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th></tr>
    <tr>
      <td>1－2</td>
      <td></td>
      <td><div class="kbcontent"><font title="课程名称">软件工程</font><br><font title="老师">王斌[教授]</font>/<font title="教学班名称">计算机2405-09<br></font>/<font title="选课人数">129人</font>/<font title="周次">1-16</font>/<font title="单双周">单周</font>/<font title="上课地点教室">B座508</font>/<font title="上课总学时">48</font>/<font title="课程性质">其他</font>/</div></td>
      <td></td><td></td><td></td><td></td><td></td>
    </tr>
    <tr>
      <td>3－4</td>
      <td></td><td></td><td></td>
      <td><div class="kbcontent"><font title="课程名称">机器学习</font><br><font title="老师">李书城</font>/<font title="教学班名称">计算机2404-06<br></font>/<font title="选课人数">30人</font>/<font title="周次">1-16</font>/<font title="单双周">双周</font>/<font title="上课地点教室">B座207</font>/<font title="上课总学时">48</font>/<font title="课程性质">专业选修课</font>/</div></td>
      <td></td><td></td><td></td>
    </tr>
  </table></body></html>`;
  let classForm = null;
  const app = harness(context, async (url, options) => {
    if (url.pathname === '/KbctjcAction.do') {
      assert.equal(url.searchParams.get('method'), 'querybj');
      assert.equal(url.searchParams.get('xnxq01id'), '2026-2027-1');
      return response(classList, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/jiaowu/pkgl/llsykb/llsykb_kb.jsp') {
      classForm = new URLSearchParams(options.body);
      return response(gridPage, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
    }
    throw new Error(`Unexpected request: ${options.method} ${url.href}`);
  });

  const list = await app.invoke(['--json', 'jwc', 'classes', '--keyword', '样例班01', '--term', '2026-2027-1']);
  assert.equal(list.exit, 0);
  assert.equal(list.payload.data.total, 1);
  assert.equal(list.payload.data.classes[0].id, 'C313A00851A44C469134FC488F969215');
  assert.equal(list.payload.data.classes[0].name, '样例班01');

  const all = await app.invoke(['--json', 'jwc', 'class-timetable', '样例班01', '--term', '2026-2027-1']);
  assert.equal(all.exit, 0);
  assert.equal(all.payload.data.class_id, 'C313A00851A44C469134FC488F969215');
  assert.equal(all.payload.data.total, 2);
  assert.equal(classForm.get('type'), 'xx04');
  assert.equal(classForm.get('xx04id'), 'C313A00851A44C469134FC488F969215');
  assert.equal(classForm.get('xnxq01id'), '2026-2027-1');
  assert.equal(all.payload.data.courses[0].class_name, '计算机2405-09');

  const week4 = await app.invoke(['--json', 'jwc', 'class-timetable', '样例班01', '--term', '2026-2027-1', '--week', '4']);
  assert.equal(week4.payload.data.total, 1);
  assert.equal(week4.payload.data.courses[0].course_name, '机器学习');
  assert.equal(week4.payload.data.courses[0].parity, '双周');
  assert.equal(week4.payload.data.courses[0].day, '星期三');
});
