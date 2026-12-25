'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { CommandError, invalid } = require('../core/errors');
const { evaluationWorkflow } = require('../platforms/jwc/evaluation');
const { clean, table } = require('./output');
const { confirm } = require('./terminal');

async function readAnswers(filename) {
  let file;
  try {
    file = await fs.open(filename, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65536) throw new Error();
    const buffer = Buffer.alloc(65537);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > 65536) throw new Error();
    return JSON.parse(buffer.subarray(0, length).toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw invalid('无法读取评教答案：请使用不超过 64 KiB 的 UTF-8 JSON 文件。');
  } finally {
    await file?.close();
  }
}

function previewAnswer(plan) {
  return [
    `批次：${clean(plan.batch.batch)}`,
    `课程：${clean(plan.course.course)}／${clean(plan.course.teacher)}`,
    table(plan.choices, ['question', 'answer']),
    ...(plan.comment ? [`评语：${clean(plan.comment)}`] : []),
  ].join('\n');
}

function previewBatch(plan) {
  return `批次：${clean(plan.batch.batch)}（${plan.pending.length} 门待提交）\n` +
    table(plan.pending, ['course', 'teacher']);
}

function registerEvaluation(root, platform, terminal, action) {
  const group = root.command('evaluation').description('查看问卷、填写本人评教与提交批次');
  const workflow = () => evaluationWorkflow(platform.client());
  const query = action.casQuery('jwc');
  const courseTable = ['id', 'course', 'teacher', 'evaluated', 'submitted', 'editable'];

  query(group.command('courses <batch-id>').description('列出评教批次内课程与提交状态'), (_, batchId) => workflow().courses(batchId),
    data => (data.first_page_only ? '平台列表存在多页，仅显示当前页。\n' : '') + table(data.courses, courseTable));

  query(group.command('show <batch-id> <course-id>').description('查看可填写的评教题目与选项'),
    (_, batchId, courseId) => workflow().show(batchId, courseId), data =>
      `${clean(data.course.course)}／${clean(data.course.teacher)}\n` + table(data.questions.map(item => ({
        field: item.field, question: item.label, choices: item.choices.map(choice => `${choice.value}：${choice.label}`).join('；'),
      })), ['field', 'question', 'choices']));

  const answer = group.command('answer <batch-id> <course-id>').description('送出本人逐项填写的单门课问卷')
    .requiredOption('--answers <file>', '本人填写的答案 JSON 文件')
    .option('--dry-run', '仅预览，不发送问卷')
    .option('--yes', '确认发送本人填写的问卷');
  action.remote(answer, async (options, batchId, courseId) => {
    const input = await readAnswers(options.answers);
    return workflow().answer(batchId, courseId, input, options, async plan => {
      if (!options.json) terminal.note(previewAnswer(plan));
      await confirm(terminal, options, '确认送出该门课的评教问卷？');
    });
  }, data => data.dry_run ? `仅预览，未填写或提交。\n${previewAnswer(data)}` :
    data.course.submitted ? '平台已确认该课程评教已提交。' : '平台已确认该课程已评价；如批次仍待提交，请执行批次提交。');

  const submit = group.command('submit <batch-id>').description('最终提交已填写完毕的本人评教批次')
    .option('--dry-run', '仅预览，不提交批次')
    .option('--yes', '确认提交整个批次');
  action.remote(submit, (options, batchId) => workflow().submit(batchId, options, async plan => {
    if (!options.json) terminal.note(previewBatch(plan));
    await confirm(terminal, options, '确认最终提交所列评教问卷？');
  }), data => data.dry_run ? `仅预览，未提交。\n${previewBatch(data)}` : `平台已确认 ${data.submitted} 门评教已提交。`);
}

module.exports = { registerEvaluation };
