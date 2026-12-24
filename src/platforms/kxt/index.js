'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { CommandError, invalid, object } = require('../../core/errors');
const { kxtClient } = require('./client');
const { createKxtTransport } = require('./login');
const { sessionStore } = require('./session');

const SHARE_LIMIT = 1024 * 1024;
const STUDENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COURSE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const QR_LIMIT = 4096;
const asText = value => typeof value === 'string' ? value : null;
const asPositive = value => Number.isSafeInteger(value) && value > 0 ? value : null;

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function courseRow(course) {
  const startPeriod = asPositive(course.start_period);
  const endPeriod = asPositive(course.end_period);
  if (!validDate(course.date) || !asText(course.course_name)?.trim() || !startPeriod || !endPeriod || startPeriod > endPeriod) {
    return null;
  }
  return {
    date: course.date,
    start_period: startPeriod,
    end_period: endPeriod,
    course_name: course.course_name,
    teacher: asText(course.teacher),
    classroom: asText(course.classroom),
  };
}

function rankCourse(entry) {
  return courseRow({
    date: asText(entry.Rq)?.slice(0, 10),
    start_period: period(entry.Class),
    end_period: period(entry.ClassEnd) || period(entry.Class),
    course_name: entry.CourseName,
    teacher: entry.TeachName,
    classroom: entry.ClassRoom,
  });
}

function scheduleWeek(data, week) {
  const reportedWeek = Number(asText(data?.WeekNow)?.match(/\d+/)?.[0]);
  return week ?? (reportedWeek >= 1 && reportedWeek <= 53 ? reportedWeek : null);
}

function normalSchedule(data, week) {
  const courses = Array.isArray(data?.Rank) && data.Rank.map(entry => object(entry) && rankCourse(entry));
  if (!courses || courses.includes(null)) {
    throw new CommandError('KXT_UPSTREAM_RESPONSE', 'KXT 课表响应缺少日期、节次或课程名。');
  }
  return { week: scheduleWeek(data, week), courses };
}

function period(value) {
  return typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value;
}

function validStudent(value) {
  if (typeof value !== 'string' || !STUDENT_ID.test(value)) throw invalid('学号格式无效。');
  return value;
}

function normalizeQrInfo(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || Buffer.byteLength(text) > QR_LIMIT) throw invalid('二维码内容格式无效。');
  if (/^https?:\/\//i.test(text)) {
    let url;
    try {
      url = new URL(text);
    } catch {
      throw invalid('二维码链接无效。');
    }
    if (url.hostname === 'wedsk12.weds.com.cn' && url.port === '8081' && url.pathname.startsWith('/kxt/qrcode/')) {
      const token = url.searchParams.get('r');
      if (!token) throw invalid('二维码链接缺少签到参数。');
      return token;
    }
  }
  return text;
}

function normalScan(data) {
  if (!object(data)) throw new CommandError('KXT_UPSTREAM_RESPONSE', '酷学途未返回预期的打卡结果。');
  const check = object(data.CheckRes);
  if (check) {
    return {
      status: 'checked_in',
      classroom: asText(check.ClassRoom),
      course_name: asText(check.ClassName),
      scan_time: check.ScanTime == null ? null : String(check.ScanTime),
    };
  }
  const messages = Array.isArray(data.PrintVal)
    ? data.PrintVal.filter(object).slice(0, 20).map(entry => ({
      label: asText(entry.v1),
      text: asText(entry.v2)?.startsWith('data:image') ? null : asText(entry.v2),
    }))
    : null;
  return messages ? { status: 'recognized', messages } : { status: 'recognized' };
}

async function sharedSchedule(file) {
  const data = await readShare(file);
  const payload = object(data?.data);
  const week = payload?.week;
  const courses = Array.isArray(payload?.courses) && payload.courses.map(course => object(course) && courseRow(course));
  if (data?.schema_version !== 1 || data.ok !== true || !['account', 'shared_file'].includes(payload?.source) ||
      !(week === null || (asPositive(week) && week <= 53)) || !courses || courses.includes(null)) {
    throw invalid('共享文件不是有效的 csucli KXT 课表导出。');
  }
  return { week, courses };
}

async function readShare(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > SHARE_LIMIT) throw new Error('Invalid share file');
    const content = Buffer.alloc(SHARE_LIMIT + 1);
    let size = 0;
    while (size < content.length) {
      const { bytesRead } = await handle.read(content, size, content.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > SHARE_LIMIT) throw new Error('Share file is too large');
    return JSON.parse(content.toString('utf8', 0, size).replace(/^\uFEFF/, ''));
  } catch {
    throw invalid('无法读取共享课表，请提供不超过 1 MiB 的 UTF-8 JSON 文件。');
  } finally {
    await handle?.close();
  }
}

function normalAttendance(data, date) {
  if (!Array.isArray(data) || data.some(entry => !object(entry))) {
    throw new CommandError('KXT_UPSTREAM_RESPONSE', '酷学途未返回预期的打卡记录。');
  }
  return data.map(entry => ({
    date,
    classroom: asText(entry.ClassRoom),
    time: asText(entry.ClassSj),
    method: asText(entry.ClassLx),
  }));
}

function courseId(value) {
  const text = asPositive(value) ? String(value) : asText(value);
  return text && COURSE_ID.test(text) && !/^0+$/.test(text) ? text : null;
}

function attendanceRank(data) {
  if (!Array.isArray(data?.Rank) || data.Rank.some(entry => !object(entry))) {
    throw new CommandError('KXT_UPSTREAM_RESPONSE', '酷学途未返回预期的课次考勤列表。');
  }
  return data.Rank;
}

function appealStatus(entry) {
  if ([0, '0', false].includes(entry.CourseState)) return null;
  if ([99, '99'].includes(entry.ClassLx)) return 'pending';
  if ([4, '4'].includes(entry.ClassLx) && [true, 1, '1', 'true'].includes(entry.AppealState)) return 'eligible';
  return null;
}

function appealCourse(entry) {
  const course = rankCourse(entry);
  const id = courseId(entry.CourseId);
  if (!course || !id) throw new CommandError('KXT_UPSTREAM_RESPONSE', '补签课次缺少有效的课程 ID、日期、节次或课程名。');
  return { course_id: id, ...course };
}

function compareCourses(left, right) {
  return left.date.localeCompare(right.date) || left.start_period - right.start_period;
}

function kxtPlatform(env, fetchImpl, directory) {
  const store = sessionStore(directory);
  const client = kxtClient(env, createKxtTransport(fetchImpl), store);
  return {
    async schedule({ week, date, sharedFile, login, student }) {
      if (date !== undefined && !validDate(date)) throw invalid('日期必须是有效的 YYYY-MM-DD。');
      if (sharedFile !== undefined && week !== undefined) throw invalid('读取共享课表时不能指定学期周次。');
      if (sharedFile !== undefined && student !== undefined) throw invalid('读取共享课表时不能指定学号。');
      const target = student === undefined ? undefined : validStudent(student);
      const shared = sharedFile !== undefined;
      const data = shared
        ? await sharedSchedule(sharedFile)
        : await client.schedule(week, result => normalSchedule(result, week), login, target);
      const courses = (date ? data.courses.filter(course => course.date === date) : data.courses)
        .sort(compareCourses);
      return { source: shared ? 'shared_file' : 'account', ...(target && { student: target }), week: data.week, courses };
    },
    async checkinHistory(date, login) {
      if (!validDate(date)) throw invalid('日期必须是有效的 YYYY-MM-DD。');
      return client.history(date, result => normalAttendance(result, date), login);
    },
    async checkinScan(qrInfo, login) {
      return client.scan(normalizeQrInfo(qrInfo), normalScan, login);
    },
    async checkinAppeals({ week, date, login }) {
      if (date !== undefined && !validDate(date)) throw invalid('日期必须是有效的 YYYY-MM-DD。');
      return client.schedule(week, data => ({
        week: scheduleWeek(data, week),
        appeals: attendanceRank(data).flatMap(entry => {
          const status = appealStatus(entry);
          return status ? [{ ...appealCourse(entry), appeal_status: status }] : [];
        }).filter(course => date === undefined || course.date === date).sort(compareCourses),
      }), login);
    },
    async checkinAppeal({ week, date, id, startPeriod, reason, dryRun }, review) {
      if (!validDate(date)) throw invalid('日期必须是有效的 YYYY-MM-DD。');
      const requestedId = courseId(id);
      if (!requestedId) throw invalid('课程 ID 无效，请以 checkin appeals 返回的 course_id 为准。');
      const remark = asText(reason)?.trim();
      if (!remark) throw invalid('补签原因不能为空。');
      const session = client.appealSession();
      const entries = attendanceRank(await session.schedule(week));
      const matches = entries.filter(entry => courseId(entry.CourseId) === requestedId &&
        asText(entry.Rq)?.slice(0, 10) === date && period(entry.Class) === startPeriod);
      if (matches.length !== 1 || appealStatus(matches[0]) !== 'eligible') {
        throw new CommandError(
          'KXT_APPEAL_NOT_ELIGIBLE',
          '未找到唯一、且当前允许补签的本人课次。请用 checkin appeals 核对周次、日期、课程 ID 和起始节次。',
          { exit: 3 },
        );
      }
      const [entry] = matches;
      const course = appealCourse(entry);
      if (dryRun) return { dry_run: true, course, reason: remark };
      await review(course);
      try {
        await session.submit({
          courseId: entry.CourseId,
          courseDay: entry.Rq,
          period: entry.Class,
          atdStateId: entry.ClassLx,
          appealRemark: remark,
        });
      } catch (error) {
        if (error instanceof CommandError) {
          throw new CommandError(error.code, `${error.message} 未重试；请先在酷学途官方端核对补签状态。`, {
            exit: error.exit, details: { stage: 'submit_appeal' },
          });
        }
        throw error;
      }
      return { submitted: true, course };
    },
    async login(login) {
      await client.login(login, normalSchedule);
      return { session_state: 'verified' };
    },
    async sessionStatus(verify) {
      const session = store.load();
      if (!session) return { session_state: 'missing' };
      if (!verify) return { session_state: 'cached' };
      await client.verifySession(session, normalSchedule);
      return { session_state: 'verified' };
    },
    clearSession: () => store.clear(),
  };
}

module.exports = { kxtPlatform };
