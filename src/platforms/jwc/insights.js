'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { CommandError, invalid } = require('../../core/errors');

function gradeSummary({ term, grades }) {
  const gradeCounts = { numeric: 0, other: 0, weighted: 0 };
  let credits = 0;
  let weightedCredits = 0;
  let weightedScores = 0;
  for (const grade of grades) {
    const hasCredits = typeof grade.credits === 'number' && Number.isFinite(grade.credits) && grade.credits >= 0;
    if (hasCredits) credits += grade.credits;
    const raw = grade.score.trim();
    if (!/^\d+(?:\.\d+)?$/.test(raw) || Number(raw) > 100) {
      gradeCounts.other += 1;
      continue;
    }
    gradeCounts.numeric += 1;
    if (!hasCredits || grade.credits === 0) continue;
    gradeCounts.weighted += 1;
    weightedCredits += grade.credits;
    weightedScores += Number(raw) * grade.credits;
  }
  const round = value => Number(value.toFixed(2));
  return {
    term, total: grades.length, grade_counts: gradeCounts,
    credits_in_records: round(credits), weighted_credits: round(weightedCredits),
    weighted_average: weightedCredits ? round(weightedScores / weightedCredits) : null,
    basis: 'numeric_scores_weighted_by_credits',
  };
}

function calendarTime(value) {
  return value.toISOString().replace(/[-:]|\.\d{3}/g, '');
}

function examTimes(value) {
  const match = /^(\d{4}-\d{2}-\d{2})\s+([0-2]\d:[0-5]\d)\s*[~～\-–—至]\s*([0-2]\d:[0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  const [, date, from, to] = match;
  function parse(time) {
    if (Number(time.slice(0, 2)) >= 24) return null;
    const result = new Date(`${date}T${time}:00+08:00`);
    if (Number.isNaN(result.getTime()) || new Date(result.getTime() + 8 * 3600000).toISOString().slice(0, 10) !== date) return null;
    return result;
  }
  const start = parse(from);
  const end = parse(to);
  return start && end && end > start ? [calendarTime(start), calendarTime(end)] : null;
}

function field(value) {
  return String(value ?? '').replace(/[\x00-\x09\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\\/g, '\\\\').replace(/\r\n?|\n/g, '\\n').replace(/[,;]/g, '\\$&');
}

function fold(line) {
  const parts = [];
  let current = '';
  let size = 0;
  for (const character of line) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > 75) {
      parts.push(current);
      current = ' ';
      size = 1;
    }
    current += character;
    size += bytes;
  }
  return [...parts, current].join('\r\n');
}

function calendarPath(value) {
  if (path.extname(value).toLowerCase() !== '.ics') throw invalid('日历输出文件须使用 .ics 后缀。');
  return path.resolve(value);
}

async function writeExamCalendar(filename, { term, exams }, now) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//csucli//CSU Exams//ZH', 'CALSCALE:GREGORIAN'];
  const skipped = [];
  const seen = new Set();
  for (const exam of exams) {
    const times = examTimes(exam.time);
    if (!times) {
      skipped.push({ course_name: exam.course_name, time: exam.time, reason: 'unrecognized_time' });
      continue;
    }
    const uid = createHash('sha256').update(JSON.stringify([term, exam.course_code, exam.course_name, exam.session, ...times, exam.room]))
      .digest('hex');
    if (seen.has(uid)) continue;
    seen.add(uid);
    lines.push('BEGIN:VEVENT', `UID:${uid}@csucli`, `DTSTAMP:${calendarTime(now)}`,
      `DTSTART:${times[0]}`, `DTEND:${times[1]}`, `SUMMARY:${field(exam.course_name)}`,
      ...(exam.room ? [`LOCATION:${field(exam.room)}`] : []), 'END:VEVENT');
  }
  if (!seen.size) return { path: null, exported: 0, skipped };
  lines.push('END:VCALENDAR');
  try {
    await fs.writeFile(filename, `${lines.map(fold).join('\r\n')}\r\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new CommandError('OUTPUT_EXISTS', '目标日历文件已存在，不覆盖。', { exit: 2 });
    throw new CommandError('STATE_WRITE_FAILED', '无法写入日历文件，请检查输出目录。');
  }
  return { path: filename, exported: seen.size, skipped };
}

module.exports = { calendarPath, gradeSummary, writeExamCalendar };
