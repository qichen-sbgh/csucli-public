'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { run } = require('../src/cli');
const { createState, LMS } = require('../src/platforms/tronclass/state');

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-report-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'skills', 'csu-report', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, 'report_cli.py'), `
const path = require('node:path');
const assert = require('node:assert/strict');
const [command, ...args] = process.argv.slice(2);
assert.equal(process.env.CSUCLI_USERNAME, undefined);
assert.equal(process.env.CSUCLI_PASSWORD, undefined);
assert.equal(process.env.GITHUB_TOKEN, undefined);
const option = name => args[args.indexOf(name) + 1];
const send = fields => console.log(JSON.stringify({schema_version: 1, ...fields}));
if (command === 'cover') {
  assert.ok(path.isAbsolute(option('--output')));
  assert.equal(path.basename(option('--fields')), '封面 fields.json');
  console.error('not included in the CLI output');
  send({ok: true, files: [option('--output')]});
} else if (command === 'example') {
  assert.ok(path.isAbsolute(option('--output-dir')));
  send({ok: false, error: 'DEPENDENCIES_MISSING', diagnostic: 'not included in the CLI output'});
  process.exitCode = 1;
} else if (command === 'generate') {
  assert.equal(path.basename(args[0]), '报告 script.py');
  assert.ok(path.isAbsolute(option('--output-dir')));
  send({ok: true, files: ['relative-path.docx']});
} else if (command === 'fill') {
  assert.equal(path.basename(args[0]), '作业.docx');
  assert.equal(path.basename(option('--fields')), '字段.json');
  assert.ok(!args.includes('样例同学'));
  if (args.includes('--fields-stdin')) {
    const fields = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    assert.deepEqual(fields, {
      学生: '样例同学', 学号: '00001234', 学院: '样例学院', 指导教师: '样例教师',
    });
  }
  send({ok: true, files: [args[0]]});
} else {
  assert.fail('Unexpected command');
}
`);
  return root;
}

async function invoke(root, args, env = {}, fetchImpl = () => assert.fail('Report must not access CSU services by default')) {
  let stdout = '';
  let stderr = '';
  const exit = await run(['--json', 'report', ...args], {
    env: {
      CSUCLI_REPORT_ROOT: root,
      CSUCLI_REPORT_PYTHON: process.execPath,
      CSUCLI_DATA_DIR: root,
      CSUCLI_USERNAME: 'test-user',
      CSUCLI_PASSWORD: 'test-password',
      GITHUB_TOKEN: 'test-token',
      ...env,
    },
    stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } },
    fetchImpl,
  });
  return { exit, stderr, payload: JSON.parse(stdout) };
}

test('report cover delegates paths to the external tool and emits a clean result', async context => {
  const root = fixture(context);
  const result = await invoke(root, ['cover', '--fields', '封面 fields.json', '--output', '报告 cover.docx']);
  assert.equal(result.exit, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.payload, {
    schema_version: 1,
    ok: true,
    data: { output_files: [path.resolve('报告 cover.docx')] },
  });
});

test('report fill accepts offline fields and requires an explicit data source', async context => {
  const root = fixture(context);
  const invalid = await invoke(root, ['fill', '作业.docx']);
  assert.equal(invalid.exit, 2);
  assert.equal(invalid.payload.error.code, 'INVALID_INPUT');
  const filled = await invoke(root, ['fill', '作业.docx', '--fields', '字段.json']);
  assert.equal(filled.exit, 0);
  assert.deepEqual(filled.payload.data.output_files, [path.resolve('作业.docx')]);
});

test('report fill passes only selected cover fields from read-only course data', async context => {
  const root = fixture(context);
  createState(root).saveSession({
    schema_version: 1, base_url: LMS,
    cookies: [{ name: 'session', value: 'fixture-cookie', domain: 'lms.csu.edu.cn', path: '/' }],
  });
  const requested = [];
  const fetchImpl = async (url, options) => {
    assert.equal(url.origin, LMS);
    assert.equal(options.method, 'GET');
    requested.push(url.pathname);
    if (url.pathname === '/api/profile') {
      return Response.json({
        id: 17, name: '样例同学', user_no: '00001234', department: { name: '样例学院' }, email: 'unused@example.com',
      });
    }
    assert.equal(url.pathname, '/api/users/17/courses');
    return Response.json({
      courses: [{ id: 42, instructors: [{ name: '样例教师' }] }], pages: 1,
    });
  };
  const filled = await invoke(root, ['fill', '作业.docx', '--course', '42', '--fields', '字段.json'], {}, fetchImpl);
  assert.equal(filled.exit, 0);
  assert.deepEqual(requested, ['/api/profile', '/api/users/17/courses']);
  assert.doesNotMatch(JSON.stringify(filled.payload), /样例同学|00001234/);
});

test('report reports missing setup and Python separately', async context => {
  const root = fixture(context);
  const missingRoot = await invoke(path.join(root, 'not-configured'), ['example']);
  assert.equal(missingRoot.exit, 2);
  assert.equal(missingRoot.payload.error.code, 'REPORT_NOT_CONFIGURED');
  const missingPython = await invoke(root, ['example'], { CSUCLI_REPORT_PYTHON: path.join(root, 'missing-python') });
  assert.equal(missingPython.exit, 2);
  assert.equal(missingPython.payload.error.code, 'REPORT_PYTHON_MISSING');
});

test('report maps upstream errors without relaying third-party diagnostics', async context => {
  const result = await invoke(fixture(context), ['example', '--output-dir', '报告 example']);
  assert.equal(result.exit, 1);
  assert.equal(result.stderr, '');
  assert.equal(result.payload.error.code, 'REPORT_DEPENDENCIES_MISSING');
  assert.doesNotMatch(JSON.stringify(result.payload), /not included in the CLI output/);
});

test('report skill points to the referenced skill without invoking Python', async context => {
  const root = fixture(context);
  const skillPath = path.join(root, 'skills', 'csu-report', 'SKILL.md');
  const env = { CSUCLI_REPORT_PYTHON: path.join(root, 'missing-python') };
  const missing = await invoke(root, ['skill'], env);
  assert.equal(missing.exit, 2);
  assert.equal(missing.payload.error.code, 'REPORT_NOT_CONFIGURED');

  fs.writeFileSync(skillPath, '# External CSU Report Skill\n');
  const located = await invoke(root, ['skill'], env);
  assert.equal(located.exit, 0);
  assert.deepEqual(located.payload.data, { skill_path: skillPath });
});

test('report validates the output suffix and rejects incompatible upstream results', async context => {
  const root = fixture(context);
  const invalid = await invoke(root, ['cover', '--output', 'cover.pdf']);
  assert.equal(invalid.exit, 2);
  assert.equal(invalid.payload.error.code, 'INVALID_INPUT');
  const badResult = await invoke(root, ['generate', '报告 script.py']);
  assert.equal(badResult.exit, 1);
  assert.equal(badResult.payload.error.code, 'REPORT_INVALID_RESPONSE');
});
