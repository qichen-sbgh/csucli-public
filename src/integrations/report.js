'use strict';

const { execFile } = require('node:child_process');
const { statSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { CommandError } = require('../core/errors');

const execute = promisify(execFile);
const DEFAULT_ROOT = path.resolve(__dirname, '../../../CSU-report-skill');
const SKILL_LAYOUT = ['skills', 'csu-report'];
const ERRORS = new Map(Object.entries({
  DEPENDENCIES_MISSING: 'CSU Report 缺少 Python 依赖，请用所选解释器安装仓库的 requirements.txt。',
  OUTPUT_EXISTS: '输出文档已存在，请选择其他文件名或目录。',
  INVALID_FIELDS: '封面字段文件无效：请用 JSON 对象，栏名和填写值见 report cover --help。',
  COVER_LAYOUT: '文档首页没有可填写的附件 7 样式封面。',
  DOCUMENT_MISSING: '找不到要填写的 Word 文档。',
  RESOURCE_MISSING: 'CSU Report 模板资源缺失，请检查外部仓库是否完整。',
  SCRIPT_MISSING: '找不到报告脚本。',
  TIMEOUT: 'CSU Report 生成超时。',
  NO_OUTPUT: '脚本没有在输出目录中创建或更新 .docx 文件。',
  GENERATION_FAILED: 'CSU Report 生成失败，请检查输入或直接运行外部报告脚本排查。',
}));
const CHILD_ENV = [
  'PATH', 'Path', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SystemRoot', 'WINDIR',
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'XDG_CACHE_HOME', 'MPLCONFIGDIR',
];

function isFile(file) {
  return statSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

function reportError(code, message, exit = 1) {
  return new CommandError(`REPORT_${code}`, message, { exit });
}

function reportRoot(env) {
  return env.CSUCLI_REPORT_ROOT ? path.resolve(env.CSUCLI_REPORT_ROOT) : DEFAULT_ROOT;
}

function reportSkill(env) {
  const skillPath = path.join(reportRoot(env), ...SKILL_LAYOUT, 'SKILL.md');
  if (!isFile(skillPath)) {
    throw reportError('NOT_CONFIGURED', '未找到 CSU Report Skill，请将 CSUCLI_REPORT_ROOT 指向外部仓库。', 2);
  }
  return { skill_path: skillPath };
}

async function runReport(args, env, fields) {
  const root = reportRoot(env);
  const bridge = path.join(root, ...SKILL_LAYOUT, 'scripts', 'report_cli.py');
  if (!isFile(bridge)) {
    throw reportError('NOT_CONFIGURED', '未找到兼容的 CSU Report，请将 CSUCLI_REPORT_ROOT 指向含 report_cli.py 的外部仓库。', 2);
  }

  const onWindows = process.platform === 'win32';
  const virtualPython = path.join(root, '.venv', ...(onWindows ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const python = env.CSUCLI_REPORT_PYTHON || (isFile(virtualPython) ? virtualPython : onWindows ? 'python' : 'python3');
  const childEnv = Object.fromEntries(CHILD_ENV.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
  let output;
  let failed = false;
  try {
    const command = execute(python, [bridge, ...args, ...(fields ? ['--fields-stdin'] : [])], {
      env: { ...childEnv, PYTHONUTF8: '1' },
      timeout: 75_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    command.child.stdin?.on('error', () => {});
    command.child.stdin?.end(fields ? JSON.stringify(fields) : undefined);
    ({ stdout: output } = await command);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw reportError('PYTHON_MISSING', '找不到 Python，请配置 CSUCLI_REPORT_PYTHON 或创建外部仓库的 .venv。', 2);
    }
    if (error.killed && error.signal === 'SIGTERM') {
      throw reportError('TIMEOUT', ERRORS.get('TIMEOUT'));
    }
    output = error.stdout;
    failed = true;
  }

  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw reportError('GENERATION_FAILED', ERRORS.get('GENERATION_FAILED'));
  }
  if (result?.schema_version === 1) {
    if (!failed && result.ok === true && Array.isArray(result.files) &&
        result.files.length > 0 && result.files.every(file => typeof file === 'string' && path.isAbsolute(file))) {
      return { output_files: result.files };
    }
    if (result.ok === false && ERRORS.has(result.error)) {
      throw reportError(result.error, ERRORS.get(result.error));
    }
  }
  throw reportError('INVALID_RESPONSE', '外部 CSU Report 的返回格式不兼容，请检查仓库版本。');
}

module.exports = { reportSkill, runReport };
