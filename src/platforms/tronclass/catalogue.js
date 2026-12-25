'use strict';

const { CommandError, invalid, positiveId } = require('../../core/errors');
const { requireList } = require('../../core/http');
const { makeup } = require('./paper');

function pick(record, keys) {
  return Object.fromEntries(keys.map(key => {
    const value = record[key];
    return [key, ['boolean', 'number', 'string'].includes(typeof value) ? value : null];
  }));
}

function localDate(now) {
  const field = number => String(number).padStart(2, '0');
  return `${now.getFullYear()}-${field(now.getMonth() + 1)}-${field(now.getDate())}`;
}

function datePart(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d/.test(value) ? value.slice(0, 10) : null;
}

function active(course, today) {
  const start = datePart(course.start_date);
  const end = datePart(course.end_date);
  return (!start || today >= start) && (!end || today <= end);
}

function listCourses(client) {
  return client.userId().then(id => client.paged(`/api/users/${id}/courses`, 'courses'));
}

async function courses(client, { activeOnly, now }) {
  const records = await listCourses(client);
  const today = localDate(now);
  return records.filter(course => !activeOnly || active(course, today))
    .map(course => ({
      ...pick(course, ['id', 'name', 'start_date', 'end_date']),
      semester: course.semester?.name ?? course.semester_name ?? null,
      active: active(course, today),
    }));
}

async function reportCoverFields(client, courseId) {
  const profile = await client.profile();
  const course = (await listCourses(client)).find(record => Number(record.id) === courseId);
  if (!course) throw new CommandError('COURSE_NOT_FOUND', '没有在当前账号的畅课课程中找到该课程。', { exit: 2 });
  const instructors = course.instructors;
  const teacher = Array.isArray(instructors) && instructors.length === 1 ? instructors[0]?.name : null;
  const fields = Object.fromEntries(Object.entries({
    学生: profile.name,
    学号: profile.user_no,
    学院: profile.department?.name,
    指导教师: teacher,
  }).filter(([, value]) => typeof value === 'string' && value.trim()).map(([label, value]) => [label, value.trim()]));
  if (!Object.keys(fields).length) {
    throw new CommandError('REPORT_FIELDS_MISSING', '畅课没有返回可用的封面信息，请用 --fields 手动填写。', { exit: 2 });
  }
  return fields;
}

const activityLists = {
  homework: (client, id) => client.paged(`/api/courses/${id}/homework-activities`, 'homework_activities'),
  exams: async (client, id) => requireList(await client.get(`/api/courses/${id}/exams`), 'exams'),
  classroom: (client, id) => client.paged(`/api/courses/${id}/classroom-list`, 'classrooms', { category: 'classroom' }),
  rollcall: async (client, id, history) => {
    const route = history
      ? `/api/course/${id}/student/${await client.userId()}/rollcalls`
      : `/api/course/${id}/student-onprogress-rollcalls`;
    return requireList(await client.get(route), 'rollcalls');
  },
};

function activityRow(record, kind) {
  switch (kind) {
    case 'homework':
      return pick(record, ['id', 'title', 'deadline', 'end_time', 'submitted', 'is_closed', 'is_in_progress']);
    case 'exams': {
      const parts = makeup(record);
      return {
        ...pick(record, ['id', 'title', 'start_time', 'end_time', 'published', 'is_closed', 'is_in_progress']),
        submitted: Array.isArray(record.exam_submissions) && record.exam_submissions.length > 0,
        makeup_id: parts?.exam.id ?? null,
        makeup_title: parts ? parts.exam.title ?? null : null,
        makeup_start_time: parts ? parts.exam.start_time ?? null : null,
        makeup_end_time: parts ? parts.exam.end_time ?? null : null,
        makeup_published: parts ? parts.exam.published ?? null : null,
        makeup_is_closed: parts ? parts.exam.is_closed ?? null : null,
        makeup_is_in_progress: parts ? parts.exam.is_in_progress ?? null : null,
        makeup_is_processing: parts ? parts.record.is_processing ?? null : null,
        makeup_submitted: parts ? parts.record.has_submitted ?? null : null,
        makeup_has_temporary_submission: parts ? parts.record.has_temporary_submission ?? null : null,
      };
    }
    case 'classroom':
      return pick(record, ['id', 'title', 'start_at', 'finish_at', 'start_time', 'end_time', 'status', 'published']);
    case 'rollcall':
      return {
        id: record.rollcall_id ?? record.id ?? record.rollcall?.id ?? null,
        title: record.title ?? record.rollcall?.title ?? null,
        time: record.rollcall_time ?? record.start_time ?? record.rollcall?.start_time ?? record.rollcall?.created_at ?? null,
        status: record.student_status ?? record.rollcall?.student_status ?? record.rollcall_status ??
          record.status ?? record.rollcall?.status ?? null,
        type: record.rollcall_type ?? record.rollcall?.rollcall_type ?? record.type ?? record.rollcall?.type ?? null,
      };
    default:
      throw new Error('Unknown activity kind');
  }
}

async function listActivities(client, kind, { courseId, allCourses, history, now }) {
  if (courseId && allCourses) throw invalid('课程 ID 和 --all-courses 不能同时使用。');
  const available = await listCourses(client);
  const today = localDate(now);
  const selected = courseId
    ? [available.find(course => Number(course.id) === courseId) || { id: courseId }]
    : available.filter(course => allCourses || active(course, today));
  const records = [];
  for (const course of selected) {
    const id = positiveId(course.id, '课程 ID');
    const list = await activityLists[kind](client, id, history);
    records.push(...list.map(record => ({
      course_id: id,
      course_name: course.name || `课程 ${id}`,
      ...activityRow(record, kind),
    })));
  }
  return records;
}

async function homeworkActivity(client, id) {
  const activity = await client.get(`/api/activities/${id}`);
  if (activity.type !== 'homework') {
    throw new CommandError('NOT_HOMEWORK', `活动 ${id} 不是作业。`, { exit: 2 });
  }
  return activity;
}

function attachmentNames(uploads) {
  return Array.isArray(uploads) ? uploads.filter(item => item && typeof item === 'object')
    .map(item => pick(item, ['id', 'name', 'title', 'size'])) : [];
}

function submissionSummary(record) {
  if (!record) return null;
  return {
    ...pick(record, ['id', 'submitted_at', 'created_at', 'updated_at', 'is_draft', 'comment', 'status']),
    score: record.final_score ?? record.score ?? null,
    method: record.submit_method_text ?? record.submit_method ?? null,
    uploads: attachmentNames(record.uploads),
  };
}

async function homeworkDetail(client, id, history) {
  const activity = await homeworkActivity(client, id);
  const user = await client.userId();
  const submission = await client.get(`/api/course/activities/${id}/students/${user}/submission`, { allow: [404] });
  const historyData = history
    ? await client.get(`/api/activities/${id}/students/${user}/submission_list`, { allow: [404] })
    : null;
  return {
    activity: {
      ...activityRow(activity, 'homework'),
      ...pick(activity, ['course_id', 'submit_by_group', 'score_percentage']),
      description: activity.data?.description ?? activity.description ?? '',
      uploads: attachmentNames(activity.uploads),
    },
    submission: submissionSummary(submission),
    ...(history ? { history: historyData ? requireList(historyData, 'list').map(submissionSummary) : [] } : {}),
  };
}

async function assessmentDetail(client, id, classroom) {
  const metadata = await client.get(classroom ? `/api/classroom-exams/${id}` : `/api/exams/${id}`);
  const record = await client.get(classroom ? `/api/classroom/${id}/result` : `/api/exams/${id}/submissions`, {
    allow: [403, 404],
  });
  return {
    assessment: {
      ...activityRow(metadata, classroom ? 'classroom' : 'exams'),
      ...pick(metadata, [
        'course_id', 'subjects_count', 'total_points', 'score_percentage',
        'answer_duration', 'limit_time', 'is_timed', 'is_quiz_control_by_subject',
      ]),
      description: metadata.description ?? metadata.data?.description ?? '',
    },
    ...(classroom
      ? { submission: submissionSummary(record) }
      : { submissions: Array.isArray(record?.submissions) ? requireList(record, 'submissions').map(submissionSummary) : [] }),
  };
}

module.exports = {
  assessmentDetail, courses, homeworkActivity, homeworkDetail, listActivities, reportCoverFields,
};
