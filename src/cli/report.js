'use strict';

const path = require('node:path');
const { invalid, positiveId } = require('../core/errors');
const { reportSkill, runReport } = require('../integrations/report');
const { reportCoverFields } = require('../platforms/tronclass/catalogue');
const { runCasQuery } = require('./cas-login');
const { clean } = require('./output');

function docxPath(value) {
  if (path.extname(value).toLowerCase() !== '.docx') throw invalid('文件必须使用 .docx 后缀。');
  return path.resolve(value);
}

function registerReport(program, context, action) {
  const { env, platforms } = context;
  const report = program.command('report').description('调用外部 CSU Report 生成报告或填写封面');
  report.addHelpText('after', '\n课程报告、实验报告或要求提交报告的畅课作业，优先运行 csucli report skill 并按其中流程制作。');
  const skill = report.command('skill').description('定位首选的外部 CSU Report Skill');
  action(skill, () => reportSkill(env), result => clean(result.skill_path).replace(/\n/g, ' '));

  const render = result => result.output_files.map(file => `已生成：${clean(file).replace(/\n/g, ' ')}`).join('\n');
  const example = report.command('example').description('生成带校徽封面的两页实验报告示例')
    .option('--output-dir <path>', '输出目录，默认当前目录');
  action.local(example, options => runReport(['example', '--output-dir', path.resolve(options.outputDir || '.')], env), render);

  async function writeCover(args, options) {
    if (options.fields) args.push('--fields', path.resolve(options.fields));
    const courseId = options.course === undefined ? undefined : positiveId(options.course, '畅课课程 ID');
    const fields = courseId === undefined ? undefined : await reportCoverFields(platforms.tronclass.client(), courseId);
    return runReport(args, env, fields);
  }

  const withCourse = (command, execute) => action.withEffects(
    { kind: 'session_write', when_options: ['--course'] },
    { kind: 'local_write' },
  )(
    command,
    (options, ...args) => options.course === undefined
      ? execute(options, ...args)
      : runCasQuery(options, context, 'tronclass', () => execute(options, ...args)),
    render,
  );

  const cover = report.command('cover').description('生成可编辑的单页校徽封面')
    .option('--fields <file>', 'UTF-8 JSON，栏名：题目、学生、学号、专业班级、指导教师、学院；缺项留空')
    .option('--course <id>', '从本人畅课课程带入可确认的封面信息（需要有效会话）')
    .requiredOption('--output <file>', '输出 .docx 文件，不覆盖已有文件');
  withCourse(cover, options => writeCover(['cover', '--output', docxPath(options.output)], options));

  const fill = report.command('fill <document>').description('填写已有报告的封面，保留正文及未指定的字段')
    .option('--fields <file>', 'UTF-8 JSON 字段，覆盖畅课带入的值')
    .option('--course <id>', '从本人畅课课程带入可确认的封面信息（需要有效会话）')
    .option('--output <file>', '另存为新 .docx；省略则更新原文件');
  withCourse(fill, (options, document) => {
    if (options.fields === undefined && options.course === undefined) throw invalid('请提供 --fields 或 --course。');
    const args = ['fill', docxPath(document)];
    if (options.output !== undefined) args.push('--output', docxPath(options.output));
    return writeCover(args, options);
  });

  const generate = report.command('generate <script>').description('执行可信的本地 CSU Report 排版脚本')
    .option('--output-dir <path>', '输出目录，默认当前目录；脚本可能覆盖同名文件');
  action.local(generate, (options, script) => runReport([
    'generate', path.resolve(script), '--output-dir', path.resolve(options.outputDir || '.'),
  ], env), render);
}

module.exports = { registerReport };
