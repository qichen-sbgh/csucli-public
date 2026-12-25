'use strict';

const { invalid } = require('../core/errors');
const { calendarPath, gradeSummary, writeExamCalendar } = require('../platforms/jwc/insights');
const { loginCasPlatform } = require('./cas-login');
const { registerEvaluation } = require('./jwc-evaluation');
const { clean, table } = require('./output');
const { confirm } = require('./terminal');

function renderGrades(data) {
  const rows = data.grades.map(grade => ({
    term: grade.earned_term || grade.first_term || '-',
    course_code: grade.course_code || '-',
    course_name: grade.course_name,
    score: grade.score || '-',
    credits: grade.credits,
    attribute: grade.attribute || '-',
    nature: grade.nature || '-',
    acquire: grade.acquire || '-',
  }));
  const scope = data.term === 'all' ? '全部学期' : data.term;
  return `共 ${data.total} 条成绩（${scope}）。\n` +
    table(rows, ['term', 'course_code', 'course_name', 'score', 'credits', 'attribute', 'nature', 'acquire']);
}

function renderTimetable(data) {
  const rows = data.courses.map(course => ({
    day: course.day || '-',
    periods: `${course.start_period}-${course.end_period}`,
    course_name: course.course_name,
    teacher: course.teacher || '-',
    weeks: course.weeks || '-',
    classroom: course.classroom || '-',
  }));
  const week = data.week ? `，第 ${data.week} 周` : '';
  return `共 ${data.total} 门次（学期 ${data.term || '-'}${week}）。\n` +
    table(rows, ['day', 'periods', 'course_name', 'teacher', 'weeks', 'classroom']);
}

function renderClasses(data) {
  return `共 ${data.total} 个班级，显示 ${data.classes.length} 个。\n` +
    table(data.classes.map(item => ({ id: item.id, name: item.name })), ['id', 'name']);
}

function renderClassTimetable(data) {
  const rows = data.courses.map(course => ({
    day: course.day || '-',
    periods: `${course.start_period}-${course.end_period}`,
    course_name: course.course_name,
    teacher: course.teacher || '-',
    class_name: shorten(course.class_name, 22),
    students: course.students || '-',
    weeks: `${course.weeks}${course.parity ? ` ${course.parity}` : ''}`,
    classroom: course.classroom || '-',
    nature: course.nature || '-',
  }));
  const week = data.week ? `，第 ${data.week} 周` : '';
  return `共 ${data.total} 门次（班级 ${data.class_name || data.class_id}，学期 ${data.term}${week}）。\n` +
    table(rows, ['day', 'periods', 'course_name', 'teacher', 'class_name', 'students', 'weeks', 'classroom', 'nature']);
}

function renderExams(data) {
  const rows = data.exams.map(exam => ({
    stage: exam.stage || '-',
    session: exam.session || '-',
    course_name: exam.course_name,
    time: exam.time || '-',
    room: exam.room || '-',
    seat: exam.seat || '-',
  }));
  const result = `共 ${data.total} 场考试（${data.term}，${data.stage === 'all' ? '全部阶段' : data.stage}）。\n` +
    table(rows, ['stage', 'session', 'course_name', 'time', 'room', 'seat']);
  if (!data.calendar) return result;
  const calendar = data.calendar.path
    ? `日历已导出 ${data.calendar.exported} 场：${clean(data.calendar.path)}`
    : '没有时间完整的考试，未生成日历。';
  return `${result}\n${calendar}${data.calendar.skipped.length ? `；${data.calendar.skipped.length} 条时间无法识别。` : ''}`;
}

function countOption(value, name, { min = 0, max = 1000000 } = {}) {
  const text = String(value);
  if (!/^\d+$/.test(text)) throw invalid(`${name}必须是非负整数。`);
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw invalid(`${name}必须在 ${min} 到 ${max} 之间。`);
  }
  return number;
}

function renderCard(data) {
  if (!data.fields.length) return '没有学籍信息。';
  return data.fields.map(field => `${field.label}：${field.value}`).join('\n');
}

function shorten(value, max = 48) {
  const textValue = String(value ?? '');
  return textValue.length > max ? `${textValue.slice(0, max)}…` : textValue;
}

function renderCourses(data) {
  const rows = data.courses.map(course => ({
    course_code: course.course_code || '-',
    course_name: course.course_name,
    teacher: course.teacher || '-',
    class_name: shorten(course.class_name),
    time_place: shorten(course.time_place),
    campus: course.campus || '-',
    selection_type: course.selection_type || '-',
  }));
  return `共 ${data.total} 门选课（学期 ${data.term || '-'}）。\n` +
    table(rows, ['course_code', 'course_name', 'teacher', 'class_name', 'time_place', 'campus', 'selection_type']);
}

function renderCalendar(data) {
  const rows = data.weeks.map(week => {
    const byDay = Object.fromEntries(week.days.map(day => [day.day, day.date || '']));
    const short = value => value ? value.slice(5) : '-';
    return {
      week: week.week,
      mon: short(byDay['星期一']),
      tue: short(byDay['星期二']),
      wed: short(byDay['星期三']),
      thu: short(byDay['星期四']),
      fri: short(byDay['星期五']),
      sat: short(byDay['星期六']),
      sun: short(byDay['星期日']),
      note: week.note || '-',
    };
  });
  return `共 ${data.total} 周（学期 ${data.term || '-'}）。\n` +
    table(rows, ['week', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 'note']);
}

function renderNotices(data) {
  const rows = data.notices.map(notice => ({
    id: notice.id || '-',
    published_at: notice.published_at || '-',
    category: notice.category || '-',
    publisher: notice.publisher || '-',
    title: notice.title,
  }));
  return `共 ${data.total} 条公告，显示 ${data.notices.length} 条。\n` +
    table(rows, ['id', 'published_at', 'category', 'publisher', 'title']);
}

function renderNotice(data) {
  const lines = [`标题：${data.title || '-'}`];
  if (data.category) lines.push(`类别：${data.category}`);
  if (data.publisher) lines.push(`发布人：${data.publisher}`);
  if (data.published_at) lines.push(`发布时间：${data.published_at}`);
  if (data.valid_period) lines.push(`有效期：${data.valid_period}`);
  lines.push('', data.content || '（无正文）');
  for (const link of data.links) lines.push(`链接：${link.text} ${link.url}`);
  return lines.join('\n');
}

function renderProgram(data) {
  const lines = [];
  if (data.title) lines.push(`培养方案：${data.title}`);
  if (data.min_credits != null) lines.push(`最低毕业学分：${data.min_credits}`);
  for (const requirement of data.requirements) {
    lines.push(`${requirement.category} / ${requirement.item}：${requirement.description}（要求：${requirement.requirement}）`);
  }
  const rows = data.courses.map(course => ({
    category: course.category,
    subcategory: course.subcategory,
    course_code: course.course_code,
    course_name: course.course_name,
    attribute: course.attribute,
    credits: course.credits,
    hours: course.hours,
    term: course.term,
  }));
  const scope = data.filter ? `筛选：${data.filter}，` : '';
  lines.push(`${scope}共 ${data.total} 门课程。`);
  lines.push(table(rows, ['category', 'subcategory', 'course_code', 'course_name', 'attribute', 'credits', 'hours', 'term']));
  return lines.join('\n');
}

function renderSelections(data) {
  return `共 ${data.total} 个选课轮次。\n` +
    table(data.rounds, ['term', 'name', 'start_at', 'end_at']);
}

function renderEvaluations(data) {
  return `共 ${data.total} 个学生评价任务。\n` +
    table(data.evaluations, ['id', 'term', 'category', 'batch', 'start_at', 'end_at']);
}

function renderThesis(data) {
  if (!data.topics.total && !data.selected.total && !data.scores.total) return '没有毕业设计相关记录。';
  const lines = [];
  lines.push(`选题列表（${data.topics.total}）：`);
  lines.push(table(data.topics.items, ['year', 'title', 'department', 'teacher', 'rank', 'selected', 'selected_count', 'preference']));
  lines.push('', `已选课题（${data.selected.total}）：`);
  lines.push(table(data.selected.items, ['year', 'title', 'department', 'teacher', 'rank', 'selected', 'selected_count']));
  lines.push('', `论文成绩（${data.scores.total}）：`);
  lines.push(table(data.scores.items, ['year', 'title', 'teacher', 'teacher_score', 'reviewer_score', 'defense_score', 'final_score']));
  return lines.join('\n');
}

function renderWarnings(data) {
  return `共 ${data.total} 条学籍预警。\n` +
    table(data.warnings, ['term', 'name', 'condition', 'result', 'tip', 'object', 'actual']);
}

function renderRecords(data) {
  return `共 ${data.total} 条学籍异动记录。\n` +
    table(data.records, ['old_class', 'old_status', 'new_college', 'new_major', 'new_class', 'new_status', 'new_state', 'change_type', 'final_status']);
}

function renderExchange(data) {
  return `共 ${data.total} 个国外交流项目。\n` +
    table(data.projects, ['term', 'project_code', 'project_name', 'category', 'school', 'status']);
}

function renderResearch(data) {
  const years = data.years.length ? data.years.join(', ') : '（暂无）';
  return `可选申报年度：${years}\n共 ${data.total} 个开放项目。\n` +
    table(data.projects, ['leader', 'year', 'name', 'capacity', 'remaining', 'preference']);
}

function renderGxhList(data) {
  const rows = data.courses.map(course => ({
    course_code: course.course_code || '-',
    course_name: course.course_name,
    nature: course.nature || '-',
    class_name: shorten(course.class_name, 26),
    teacher: course.teacher || '-',
    time: shorten(course.time, 26),
    place: shorten(course.place, 18),
    campus: course.campus || '-',
    remaining: course.remaining ?? '-',
    capacity: course.capacity ?? '-',
    state: course.review_status || (course.can_apply ? '可申请' : course.can_cancel ? '待审核' : '-'),
    course_id: course.course_id || '-',
  }));
  return `共 ${data.total} 门可选课程（学期 ${data.term}，类型 ${data.kind}），显示 ${data.courses.length} 门。\n` +
    table(rows, ['course_code', 'course_name', 'nature', 'class_name', 'teacher', 'time', 'place', 'campus', 'remaining', 'capacity', 'state', 'course_id']);
}

function renderGxhDropList(data) {
  const rows = data.courses.map(course => ({
    course_code: course.course_code || '-',
    course_name: course.course_name,
    class_name: shorten(course.class_name, 26),
    teacher: course.teacher || '-',
    time: shorten(course.time, 26),
    place: shorten(course.place, 20),
    campus: course.campus || '-',
    drop_id: course.drop_id || '-',
  }));
  return `共 ${data.total} 门可退选课程（学期 ${data.term}），显示 ${data.courses.length} 门。\n` +
    table(rows, ['course_code', 'course_name', 'class_name', 'teacher', 'time', 'place', 'campus', 'drop_id']);
}

function renderGxhRecords(data) {
  const rows = data.records.map(record => ({
    course_code: record.course_code || '-',
    course_name: record.course_name,
    class_name: shorten(record.class_name, 24),
    teacher: record.teacher || '-',
    review_status: record.review_status || '-',
    selected: record.selected ? '是' : '否',
    can_cancel: record.can_cancel ? '是' : '否',
    course_id: record.course_id || '-',
  }));
  return `共 ${data.total} 条申请记录（学期 ${data.term}），显示 ${data.records.length} 条。\n` +
    table(rows, ['course_code', 'course_name', 'class_name', 'teacher', 'review_status', 'selected', 'can_cancel', 'course_id']);
}

function renderGxhAction(data) {
  if (data.dry_run) {
    return [
      `操作：${data.action}`,
      `ID：${data.id}`,
      `学期：${data.term || '当前学期'}`,
      `类型：${data.kind ?? '-'}`,
      '仅预览；未提交写请求。',
    ].join('\n');
  }
  return data.message || '操作已提交。';
}

function renderDeferList(data) {
  const rows = data.courses.map(course => ({
    index: course.index ?? '-',
    course_code: course.course_code,
    course_name: course.course_name,
    hours: course.hours || '-',
    credits: course.credits || '-',
    exam_type: course.exam_type || '-',
    reason: course.reason || '-',
    audit_status: course.audit_status || '-',
    applied_at: course.applied_at || '-',
    apply_available: course.apply_available ? '是' : '否',
    cancel_available: course.cancel_available ? '是' : '否',
  }));
  return `共 ${data.total} 门课程${data.term ? `（学期 ${data.term}）` : ''}。\n` +
    table(rows, ['index', 'course_code', 'course_name', 'hours', 'credits', 'exam_type', 'reason', 'audit_status', 'applied_at', 'apply_available', 'cancel_available']);
}

function renderDeferAction(data) {
  if (data.dry_run) {
    return [
      `操作：缓考${data.action === 'defer_cancel' ? '撤销' : '申请'}`,
      `课程：${data.course_code}`,
      ...(data.reason ? [`理由：${data.reason}`] : []),
      ...(data.phone ? [`联系电话：${data.phone}`] : []),
      ...(data.proof ? [`证明文件：${data.proof}`] : []),
      '仅预览；未提交写请求。',
    ].join('\n');
  }
  return data.message || '操作已提交。';
}

function renderRetakeList(data) {
  const rows = data.courses.map(course => ({
    index: course.index,
    course_name: course.course_name,
    hours: course.hours || '-',
    credits: course.credits || '-',
    replacement_code: course.replacement_code || '-',
    replacement_name: shorten(course.replacement_name, 22) || '-',
    status: course.status || '-',
    place: shorten(course.place, 16) || '-',
    time: shorten(course.time, 18) || '-',
    teacher: course.teacher || '-',
    apply_available: course.apply_available ? '是' : '否',
    drop_available: course.drop_available ? '是' : '否',
  }));
  return `共 ${data.total} 门重修相关课程。\n` +
    table(rows, ['index', 'course_name', 'hours', 'credits', 'replacement_code', 'replacement_name', 'status', 'place', 'time', 'teacher', 'apply_available', 'drop_available']);
}

function renderRetakeAction(data) {
  if (data.dry_run) {
    return [
      `操作：重修${data.action === 'retake_drop' ? '退课' : '报名'}`,
      `课程序号：${data.index}`,
      '仅预览；未提交写请求。',
    ].join('\n');
  }
  return data.message || '操作已提交。';
}

function gxhKind(value) {
  const kind = String(value ?? '4').trim();
  if (!['1', '2', '4'].includes(kind)) throw invalid('kind 只能是 1、2 或 4。');
  return Number(kind);
}

function registerJwc(program, platform, context, action) {
  const { terminal } = context;
  const query = action.casQuery('jwc');
  const root = program.command('jwc').description('中南大学教务系统（成绩、课表、考试、学籍、选课、缓考、重修等）');

  action.session(root.command('login')
    .option('--force', '不复用已有会话，重新登录')
    .option('--diagnose', '在 stderr 显示脱敏认证步骤')
    .description('通过学校 CAS 登录教务系统（优先读 CSUCLI_USERNAME / CSUCLI_PASSWORD）'),
  options => loginCasPlatform(options, context, 'jwc', platform),
  result => result.reused_session ? '已有有效教务系统会话，无需重新登录。' : '教务系统登录成功，本地会话已保存。');

  action(root.command('status').option('--verify', '请求教务系统核对远端会话').description('检查本地教务系统会话'),
    async options => {
      const result = await platform.status(options.verify);
      const state = !result.local_session ? 'missing' : result.verified ? 'verified' : 'cached';
      return { platform: 'jwc', ...result, session_state: state };
    }, result => {
      if (!result.local_session) return '没有本地教务系统会话。';
      if (!result.verified) return '有本地教务系统会话（未检查远端有效性）。';
      return `教务系统会话有效：${result.name}（${result.student_id}）`;
    });

  query(root.command('profile').description('查看本人姓名和学号'), async () => platform.client().profile(),
    data => `姓名：${data.name}\n学号：${data.student_id}`);

  query(root.command('terms').description('列出成绩查询可选的学年学期'), async () => ({
    terms: await platform.client().terms(),
  }), data => data.terms.length ? data.terms.join('\n') : '没有可用的学年学期。');

  query(root.command('grades').description('查询成绩')
    .option('--term <term>', '学年学期，例如 2025-2026-1；默认全部学期'), async options => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    return platform.client().grades(term);
  }, renderGrades);

  query(root.command('grade-summary').description('统计成绩记录、学分与百分制加权均分（非官方绩点）')
    .option('--term <term>', '学年学期；默认全部学期'), async options => {
    const term = options.term?.trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    return gradeSummary(await platform.client().grades(term));
  }, data => `成绩记录：${data.total} 条；记录学分：${data.credits_in_records}；` +
    `百分制加权均分：${data.weighted_average ?? '不可计算'}（${data.grade_counts.weighted} 条计入，非官方绩点）。`);

  query(root.command('timetable').description('查询学期课表')
    .option('--term <term>', '学年学期，例如 2025-2026-1；默认当前学期')
    .option('--week <n>', '只看指定教学周（1-60）'), async options => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    let week;
    if (options.week !== undefined) {
      if (!/^\d+$/.test(String(options.week))) throw invalid('week 必须是 1 到 60 的整数。');
      week = Number(options.week);
      if (week < 1 || week > 60) throw invalid('week 必须是 1 到 60 的整数。');
    }
    return platform.client().timetable({ term, week });
  }, renderTimetable);

  query(root.command('classes').description('查询班级列表（用于查其他班课表）')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--keyword <text>', '班级名称关键字')
    .option('--limit <n>', '返回数量（1-200）', '50')
    .option('--start <n>', '起始偏移（默认 0）', '0'), async options => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    const limit = countOption(options.limit, 'limit', { min: 1, max: 200 });
    const start = countOption(options.start, 'start', { max: 100000 });
    return platform.client().classes({ term, keyword: options.keyword || '', start, limit });
  }, renderClasses);

  query(root.command('class-timetable <class>').description('查询指定班级的课表')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--week <n>', '只看指定教学周（1-60）'), async (options, className) => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    let week;
    if (options.week !== undefined) {
      if (!/^\d+$/.test(String(options.week))) throw invalid('week 必须是 1 到 60 的整数。');
      week = Number(options.week);
      if (week < 1 || week > 60) throw invalid('week 必须是 1 到 60 的整数。');
    }
    return platform.client().classTimetable({ className, term, week });
  }, renderClassTimetable);

  query(root.command('exams').description('查询考试安排')
    .option('--term <term>', '学年学期，例如 2026-2027-1；默认当前学期')
    .option('--stage <stage>', '考试阶段：期初、期中、期末，或 1/2/3')
    .option('--ics <file>', '导出时间完整的考试至新的 .ics 文件'), async options => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    const filename = options.ics === undefined ? null : calendarPath(options.ics);
    const data = await platform.client().exams({ term, stage: options.stage });
    return filename ? { ...data, calendar: await writeExamCalendar(filename, data, context.now()) } : data;
  }, renderExams, [{ kind: 'local_write', when_options: ['--ics'] }]);

  query(root.command('card').description('查看学籍卡片信息'), async () => platform.client().card(), renderCard);

  query(root.command('courses').description('查询选课结果')
    .option('--term <term>', '学年学期，例如 2026-2027-1；默认当前学期'), async options => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    return platform.client().courses(term);
  }, renderCourses);

  query(root.command('calendar').description('查看教学周历')
    .option('--term <term>', '学年学期，例如 2026-2027-1；默认当前学期'), async options => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    return platform.client().calendar(term);
  }, renderCalendar);

  query(root.command('notices').description('查看教务公告列表')
    .option('--limit <n>', '返回数量（1-200）', '20')
    .option('--start <n>', '起始偏移（默认 0）', '0'), async options => {
    const limit = countOption(options.limit, 'limit', { min: 1, max: 200 });
    const start = countOption(options.start, 'start', { max: 100000 });
    return platform.client().notices({ limit, start });
  }, renderNotices);

  query(root.command('notice <id>').description('查看教务公告正文'),
    (options, id) => platform.client().notice(id), renderNotice);

  query(root.command('program').description('查看培养方案课程要求与课程列表')
    .option('--category <keyword>', '按课程类别或课程名称筛选'), async options => {
    const data = await platform.client().program();
    const filter = options.category === undefined ? null : String(options.category).trim();
    if (!filter) return { ...data, filter: null };
    const lower = filter.toLowerCase();
    const courses = data.courses.filter(course => [
      course.category, course.subcategory, course.course_code, course.course_name,
    ].some(value => String(value).toLowerCase().includes(lower)));
    return { ...data, filter, total: courses.length, courses };
  }, renderProgram);

  query(root.command('selections').description('查看选课轮次（只读）'),
    async () => platform.client().selections(), renderSelections);

  query(root.command('evaluations').description('查看学生评教任务（只读）'),
    async () => platform.client().evaluations(), renderEvaluations);
  registerEvaluation(root, platform, terminal, action);

  query(root.command('thesis').description('查看毕业设计选题、已选课题和论文成绩（只读）'),
    async () => platform.client().thesis(), renderThesis);

  query(root.command('warnings').description('查询学籍预警'),
    async () => platform.client().warnings(), renderWarnings);

  query(root.command('records').description('查询学籍异动记录'),
    async () => platform.client().records(), renderRecords);

  query(root.command('exchange').description('查看国外交流项目（只读）'),
    async () => platform.client().exchange(), renderExchange);

  query(root.command('research').description('查看课外科研训练年度与开放项目（只读）'),
    async () => platform.client().research(), renderResearch);

  const gxh = root.command('gxh').description('个性化选课（补选/退选，写操作需确认）');
  query(gxh.command('list').description('查询可选课程（只读）')
    .option('--kind <n>', '类型：1/2/4，默认 4（初修退选课）', '4')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--keyword <text>', '课程关键字')
    .option('--teacher <text>', '上课老师')
    .option('--limit <n>', '返回数量（1-100）', '15')
    .option('--start <n>', '起始偏移（默认 0）', '0'), async options => {
    const kind = gxhKind(options.kind);
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    const limit = countOption(options.limit, 'limit', { min: 1, max: 100 });
    const start = countOption(options.start, 'start', { max: 100000 });
    return platform.client().gxhList({
      kind, term, keyword: options.keyword || '', teacher: options.teacher || '', start, limit,
    });
  }, renderGxhList);

  query(gxh.command('drop-list').description('查询可退选课程（只读）')
    .option('--kind <n>', '类型，默认 1', '1')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--limit <n>', '返回数量（1-100）', '15')
    .option('--start <n>', '起始偏移（默认 0）', '0'), async options => {
    const kind = gxhKind(options.kind);
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    const limit = countOption(options.limit, 'limit', { min: 1, max: 100 });
    const start = countOption(options.start, 'start', { max: 100000 });
    return platform.client().gxhDropList({ kind, term, start, limit });
  }, renderGxhDropList);

  query(gxh.command('records').description('查询选/退课申请处理情况（只读）')
    .option('--kind <n>', '类型，默认 1', '1')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--limit <n>', '返回数量（1-100）', '15')
    .option('--start <n>', '起始偏移（默认 0）', '0'), async options => {
    const kind = gxhKind(options.kind);
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    const limit = countOption(options.limit, 'limit', { min: 1, max: 100 });
    const start = countOption(options.start, 'start', { max: 100000 });
    return platform.client().gxhRecords({ kind, term, start, limit });
  }, renderGxhRecords);

  action.remote(gxh.command('apply <course-id>').description('提交个性化选课申请（写操作）')
    .option('--kind <n>', '类型，默认 4', '4')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--reason <text>', '申请理由', '')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认提交'), async (options, courseId) => {
    const kind = gxhKind(options.kind);
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    if (options.dryRun) return { dry_run: true, action: 'gxh_apply', id: courseId, kind, term: term ?? null };
    await confirm(terminal, options, `确认提交个性化选课申请（课程 ID ${courseId}）？`);
    return platform.client().gxhApply(courseId, { kind, term, reason: options.reason || '' });
  }, renderGxhAction);

  action.remote(gxh.command('cancel <course-id>').description('取消个性化选课申请（写操作）')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认取消'), async (options, courseId) => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    if (options.dryRun) return { dry_run: true, action: 'gxh_cancel', id: courseId, term: term ?? null };
    await confirm(terminal, options, `确认取消课程 ID ${courseId} 的选课申请？`);
    return platform.client().gxhCancelApply(courseId, { term });
  }, renderGxhAction);

  action.remote(gxh.command('drop <drop-id>').description('提交个性化退课申请（写操作）')
    .option('--kind <n>', '类型，默认 1', '1')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--reason <text>', '申请理由', '')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认提交'), async (options, dropId) => {
    const kind = gxhKind(options.kind);
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    if (options.dryRun) return { dry_run: true, action: 'gxh_drop', id: dropId, kind, term: term ?? null };
    await confirm(terminal, options, `确认提交退课申请（退课 ID ${dropId}）？`);
    return platform.client().gxhDrop(dropId, { kind, term, reason: options.reason || '' });
  }, renderGxhAction);

  action.remote(gxh.command('cancel-drop <drop-id>').description('取消个性化退课申请（写操作）')
    .option('--term <term>', '学年学期；默认当前学期')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认取消'), async (options, dropId) => {
    const term = options.term === undefined ? undefined : String(options.term).trim();
    if (options.term !== undefined && !term) throw invalid('term 不能为空。');
    if (options.dryRun) return { dry_run: true, action: 'gxh_cancel_drop', id: dropId, term: term ?? null };
    await confirm(terminal, options, `确认取消退课 ID ${dropId} 的退课申请？`);
    return platform.client().gxhCancelDrop(dropId, { term });
  }, renderGxhAction);

  const defer = root.command('defer').description('缓考申请（写操作需确认）');
  query(defer.command('list').description('查看缓考课程与申请状态（只读）'),
    async () => platform.client().deferList(), renderDeferList);
  action.remote(defer.command('apply').description('提交缓考申请（写操作，需上传图片证明）')
    .requiredOption('--course-code <code>', '课程编号/名称或序号')
    .requiredOption('--reason <reason>', '申请理由：因伤病/因事假离校等/考试冲突/因参赛实习离校等/疫情未返校')
    .requiredOption('--detail <text>', '缓考原因说明（不超过 500 字）')
    .requiredOption('--phone <phone>', '联系电话')
    .requiredOption('--proof <path>', '证明图片（png/jpg/jpeg）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认提交'), async options => {
    if (options.dryRun) {
      return {
        dry_run: true, action: 'defer_apply', course_code: options.courseCode,
        reason: options.reason, phone: options.phone, proof: options.proof,
      };
    }
    await confirm(terminal, options, `确认提交课程 ${options.courseCode} 的缓考申请？`);
    return platform.client().deferApply({
      courseCode: options.courseCode, reason: options.reason, detail: options.detail,
      phone: options.phone, proof: options.proof,
    });
  }, renderDeferAction);
  action.remote(defer.command('cancel').description('撤销缓考申请（写操作）')
    .requiredOption('--course-code <code>', '课程编号/名称或序号')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认撤销'), async options => {
    if (options.dryRun) return { dry_run: true, action: 'defer_cancel', course_code: options.courseCode };
    await confirm(terminal, options, `确认撤销课程 ${options.courseCode} 的缓考申请？`);
    return platform.client().deferCancel(options.courseCode);
  }, renderDeferAction);

  const retake = root.command('retake').description('重修报名选课（写操作需确认）');
  query(retake.command('list').description('查看重修课程列表（只读）'),
    async () => platform.client().retakeList(), renderRetakeList);
  action.remote(retake.command('apply <index>').description('报名重修课程（写操作）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认报名'), async (options, index) => {
    if (options.dryRun) return { dry_run: true, action: 'retake_apply', index };
    await confirm(terminal, options, `确认报名序号 ${index} 的重修课程？`);
    return platform.client().retakeApply(index);
  }, renderRetakeAction);
  action.remote(retake.command('drop <index>').description('退重修课程（写操作）')
    .option('--dry-run', '仅预览，不提交')
    .option('--yes', '确认退课'), async (options, index) => {
    if (options.dryRun) return { dry_run: true, action: 'retake_drop', index };
    await confirm(terminal, options, `确认退掉序号 ${index} 的重修课程？`);
    return platform.client().retakeDrop(index);
  }, renderRetakeAction);
}

module.exports = { registerJwc };
