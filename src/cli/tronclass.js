'use strict';

const { positiveId } = require('../core/errors');
const { takeClassroom, takeExam } = require('../platforms/tronclass/assessment');
const { assessmentDetail, courses, homeworkDetail, listActivities } = require('../platforms/tronclass/catalogue');
const { checkin, retractHomework, submitHomework } = require('../platforms/tronclass/submission');
const {
  loginCasPlatform, platformLogout, platformStatus, renderLogout, renderPlatformLogin, renderSessionStatus,
} = require('./cas-login');
const { examPrompt } = require('./exam-prompt');
const { clean, fromHtml, table } = require('./output');
const { confirm, requireInteractive } = require('./terminal');

const columns = {
  homework: ['course_name', 'id', 'title', 'deadline', 'submitted', 'is_closed'],
  exams: [
    'course_name', 'id', 'title', 'start_time', 'end_time', 'is_closed',
    'makeup_id', 'makeup_end_time', 'makeup_is_closed', 'makeup_submitted',
  ],
  classroom: ['course_name', 'id', 'title', 'status', 'start_at', 'finish_at'],
  rollcall: ['course_name', 'id', 'title', 'time', 'status'],
};

function renderDetail(data) {
  const item = data.activity || data.assessment;
  const header = [`${clean(item.title || '详情')}（${item.id ?? '-'}）`];
  for (const field of [
    'course_id', 'deadline', 'start_time', 'end_time', 'start_at', 'finish_at',
    'status', 'subjects_count', 'total_points', 'answer_duration', 'limit_time', 'score_percentage',
    'makeup_id', 'makeup_title', 'makeup_start_time', 'makeup_end_time', 'makeup_published',
    'makeup_is_closed', 'makeup_is_in_progress', 'makeup_is_processing', 'makeup_submitted',
    'makeup_has_temporary_submission',
  ]) {
    if (item[field] != null) header.push(`${field}: ${clean(item[field])}`);
  }
  if (item.description) header.push(fromHtml(item.description));
  for (const upload of item.uploads || []) header.push(`教师附件：${clean(upload.name ?? upload.title ?? upload.id)}`);
  if (data.submissions) {
    header.push(`本人考试提交：\n${table(data.submissions, ['id', 'submitted_at', 'method', 'score'])}`);
  } else {
    header.push(data.submission?.id
      ? `我的记录：${clean(data.submission.id)}${data.submission.is_draft ? '（草稿）' : ''}`
      : '没有可显示的提交记录。');
  }
  if (data.submission?.comment) header.push(fromHtml(data.submission.comment));
  for (const upload of data.submission?.uploads || []) header.push(`已交附件：${clean(upload.name ?? upload.title ?? upload.id)}`);
  if (data.history) header.push(`历史提交：\n${table(data.history, ['id', 'submitted_at', 'score', 'status'])}`);
  return header.filter(Boolean).join('\n');
}

function renderPlan(plan) {
  const lines = [`作业：${clean(plan.title)}（${plan.activity_id}）`];
  if (plan.is_closed) lines.push('该作业已截止，是否接受由服务端判定。');
  if (plan.submit_by_group) lines.push('该作业按小组提交，按平台规则处理。');
  if (plan.comment) lines.push(`提交说明：${clean(plan.comment)}`);
  for (const file of plan.files) lines.push(`附件：${clean(file.name)}（${file.size} bytes）`);
  if (plan.dry_run) lines.push('仅预览；未上传文件、未提交。');
  return lines.join('\n');
}

function renderRetractPlan(plan) {
  const lines = [`作业：${clean(plan.title)}（${plan.activity_id}）`, `提交记录：${plan.submission_id}`];
  if (plan.is_closed) lines.push('该作业已截止，是否允许撤回由服务端判定。');
  for (const upload of plan.uploads) lines.push(`已交附件：${clean(upload.name ?? upload.id)}`);
  if (plan.dry_run) lines.push('仅预览；未撤回。');
  return lines.join('\n');
}

function registerTronClass(program, platform, context, action) {
  const { now, terminal } = context;
  const query = action.casQuery('tronclass');
  const root = program.command('tronclass').description('管理畅课课程、作业、考试及点名');
  action.session(root.command('login').description('通过学校 CAS 登录畅课（优先读 CSUCLI_USERNAME / CSUCLI_PASSWORD）')
    .option('--force', '不复用已有会话，重新登录')
    .option('--remember-cas', '在 macOS 上按需复用或缓存终端 CAS 会话')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤'),
  options => loginCasPlatform(options, context, 'tronclass', platform), renderPlatformLogin);
  action(root.command('status').description('检查本地畅课会话')
    .option('--verify', '联网核对畅课会话'),
  options => platformStatus(platform, 'tronclass', options.verify), renderSessionStatus);
  action.logout(root.command('logout').description('退出畅课（默认仅清除本地会话）')
    .option('--remote', '先请求畅课退出，成功后删除本地会话')
    .option('--yes', '确认远端退出'),
  options => platformLogout(platform, 'tronclass', terminal, options), renderLogout);

  const config = root.command('config').description('管理本地畅课配置');
  action(config.command('show').description('查看当前畅课地址'), () => ({
    base_url: platform.state.configuredUrl(),
  }), data => data.base_url);
  action(config.command('path').description('查看配置文件路径'), () => ({
    path: platform.state.configFile,
  }), data => data.path);
  action.local(config.command('set-url <url>').description('保存 CSU 畅课地址'), (_, url) => ({
    base_url: platform.state.setUrl(url),
  }), data => `畅课地址：${data.base_url}`);

  const coursesGroup = root.command('courses').description('查询自己的课程');
  query(coursesGroup.command('list').option('--active', '仅显示当前课程').description('列出课程'),
    options => courses(platform.client(), { activeOnly: options.active, now: now() }),
    data => table(data, ['id', 'name', 'semester', 'start_date', 'end_date', 'active']));

  function list(group, name, kind, label) {
    const command = group.command(`${name} [course-id]`).description(label)
      .option('--all-courses', '未指定课程时查询全部历史课程');
    if (kind === 'rollcall') command.option('--history', '查历史点名而非进行中的点名');
    query(command, (options, course) => listActivities(platform.client(), kind, {
      courseId: course === undefined ? undefined : positiveId(course, '课程 ID'),
      allCourses: options.allCourses,
      history: options.history,
      now: now(),
    }), data => table(data, columns[kind]));
  }

  const homework = root.command('homework').description('查询或提交作业');
  list(homework, 'list', 'homework', '列出作业');
  query(homework.command('show <id>').option('--history', '包含历史提交').description('查看作业和本人提交'),
    (options, id) => homeworkDetail(platform.client(), positiveId(id, '作业 ID'), options.history),
    renderDetail);
  const submit = homework.command('submit <id>').description('上传附件并提交作业')
    .option('--comment <text>', '提交说明')
    .option('--file <path>', '附件路径，可重复', (file, files) => [...files, file], [])
    .option('--dry-run', '读取作业信息并预览，不上传、不提交')
    .option('--yes', '跳过提交确认');
  action.remote(submit, (options, id) => submitHomework(
    platform.client(), positiveId(id, '作业 ID'), options, async plan => {
      if (!options.json) terminal.note(renderPlan(plan));
      await confirm(terminal, options, '上传所列附件并提交作业？');
    },
  ), data => data.dry_run ? renderPlan(data) : `作业已提交，附件 ${data.uploaded_files.length} 个。`);
  const retract = homework.command('retract <id>').description('撤回已提交的作业并转为草稿')
    .option('--dry-run', '读取作业和提交记录并预览，不撤回')
    .option('--yes', '跳过撤回确认');
  action.remote(retract, (options, id) => retractHomework(
    platform.client(), positiveId(id, '作业 ID'), options, async plan => {
      if (!options.json) terminal.note(renderRetractPlan(plan));
      await confirm(terminal, options, `确认撤回作业（提交记录 ${plan.submission_id}）并转为草稿？`);
    },
  ), data => data.dry_run ? renderRetractPlan(data) : `作业已撤回为草稿（提交记录 ${data.submission_id}）。`);

  const exams = root.command('exams').description('查询考试或由本人作答');
  list(exams, 'list', 'exams', '列出考试与补考');

  function show(group, name, classroom) {
    query(group.command(`${name} <id>`).description(classroom ? '查看课堂测试与本人记录' : '查看考试、补考与本人记录'),
      (_, id) => assessmentDetail(platform.client(), positiveId(id, '测验 ID'), classroom), renderDetail);
  }

  function take(group, name, classroom) {
    const description = classroom
      ? '由本人逐题输入，仅用于允许且无客户端限制的测验'
      : '由本人逐题输入，自动识别开放中的补考，仅用于无客户端限制的测验';
    action.remote(group.command(`${name} <id>`).description(description)
      .option('--yes', '跳过确认提示，仍需交互输入答案'),
    (options, id) => {
      requireInteractive(terminal, options.json);
      const workflow = classroom ? takeClassroom : takeExam;
      return workflow(platform.client(), positiveId(id, '测验 ID'), { now, ui: examPrompt(terminal, options) });
    }, result => classroom
      ? result.available ? `本次提交 ${result.submitted} 题。` : '当前没有终端可作答的题目。'
      : `${result.makeup ? '补考' : '考试'}已交卷，作答 ${result.answered} 道。`);
  }

  show(exams, 'show', false);
  take(exams, 'take', false);
  list(exams, 'classroom-list', 'classroom', '列出课堂测试');
  show(exams, 'classroom-show', true);
  take(exams, 'classroom-take', true);

  const classroom = root.command('classroom').description('课堂测试（也可通过 exams classroom-* 操作）');
  list(classroom, 'list', 'classroom', '列出课堂测试');
  show(classroom, 'show', true);
  take(classroom, 'take', true);

  const rollcall = root.command('rollcall').description('查询点名及本人签到');
  list(rollcall, 'list', 'rollcall', '列出点名');
  const sign = rollcall.command('checkin [id]').description('按服务器允许的方式提交一次本人签到')
    .option('--code <digits>', '现场取得的数字码')
    .option('--qr-json <text>', '现场二维码解码后的 JSON 文本')
    .option('--qr-file <path>', '包含解码文本的 UTF-8 文件')
    .option('--self', '服务端允许的自助登记')
    .option('--yes', '跳过签到确认');
  action.withEffects('remote_write', 'local_write')(sign, (options, id) => checkin(platform.client(), platform.state,
    id === undefined ? undefined : positiveId(id, '点名 ID'), options,
    plan => confirm(terminal, options, `确认本人签到（ID ${plan.rollcall_id}，方式 ${plan.mode}）？`)),
  data => `点名签到成功（ID ${data.rollcall_id}）。`);
}

module.exports = { registerTronClass };
