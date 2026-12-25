'use strict';

const { CommandError, object } = require('../../core/errors');

const settingName = key => key.toLowerCase().replace(/[_-]/g, '');
const restrictions = new Set([
  'enable_anti_cheat', 'enable_invigilation', 'disable_copy_paste',
  'limit_answer_on_signle_client', 'limit_answer_on_single_client', 'is_ip_constrained',
  'leaving_window_limit', 'leaving_window_timeout', 'is_fullscreen_mode', 'disable_devtool',
].map(settingName));
const selectionTypes = new Set(['single_selection', 'multiple_selection', 'true_or_false']);
const composites = new Set(['cloze', 'matching', 'media']);
const section = 'paragraph_desc';

function records(value) {
  return Array.isArray(value) ? value.filter(object) : [];
}

function enabled(value) {
  if (typeof value === 'string') return !['', '0', 'false', 'none', 'null'].includes(value.trim().toLowerCase());
  return Boolean(value);
}

function assertUnrestricted(metadata) {
  for (const settings of [metadata, metadata.settings, metadata.restrictions, metadata.exam_settings].filter(object)) {
    for (const [key, value] of Object.entries(settings)) {
      const name = settingName(key);
      if ((restrictions.has(name) || /(?:proctor|invigilat|anticheat)/.test(name)) && enabled(value)) {
        throw new CommandError('ASSESSMENT_RESTRICTED', '该测验要求监考或客户端约束，请使用官方客户端。', { exit: 4 });
      }
    }
  }
}

function timestamp(value) {
  if (typeof value !== 'string' || !value) return NaN;
  const timezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? '' : 'Z';
  return Date.parse(value + timezone);
}

function makeup(metadata) {
  const record = object(metadata?.make_up_record);
  const exam = object(record?.makeup_exam);
  return record && exam ? { record, exam } : null;
}

function examOpen(metadata, now) {
  if (metadata.published === false || metadata.is_assigned_to_current_user === false ||
      metadata.is_closed === true || metadata.is_closed_for_examinee === true) return false;
  const start = timestamp(metadata.start_time || metadata.start_at);
  const end = timestamp(metadata.end_time || metadata.finish_at);
  if (now < start || now >= end) return false;
  return metadata.is_in_progress === true ||
    (Number.isFinite(start) && Number.isFinite(end) && now >= start && now < end);
}

function assertAvailable(metadata, classroom, now) {
  assertUnrestricted(metadata);
  if (metadata.published === false || metadata.is_assigned_to_current_user === false ||
      metadata.is_closed === true || metadata.is_closed_for_examinee === true) {
    throw new CommandError('ASSESSMENT_UNAVAILABLE', '当前账号不能参加此测验。', { exit: 4 });
  }
  const start = timestamp(metadata.start_time || metadata.start_at);
  const end = timestamp(metadata.end_time || metadata.finish_at);
  if (now < start || now >= end ||
      (classroom ? metadata.status !== 'start' : !examOpen(metadata, now))) {
    throw new CommandError('ASSESSMENT_UNAVAILABLE', '测验未处于可作答状态，请检查开放时间。', { exit: 4 });
  }
  if (!classroom && metadata.has_temporary_submission === true) {
    throw new CommandError('DRAFT_EXISTS', '发现未完成的临时答卷，请在官方客户端继续。');
  }
}

function children(subject) {
  return records(subject.sub_subjects).sort((first, second) => (Number(first.sort) || 0) - (Number(second.sort) || 0));
}

function flatten(paper) {
  return records(paper.subjects).flatMap(subject => {
    const nested = children(subject);
    return nested.length && subject.type !== section && !composites.has(subject.type) ? nested : [subject];
  });
}

function makeEntry(subject, context) {
  const { type, id, description, parent_id: parentId } = subject;
  const options = records(subject.options);
  const answer = { subject_id: id };
  if (parentId) answer.parent_id = parentId;
  let supported = id != null;
  let blankCount = 0;
  if (selectionTypes.has(type)) {
    answer.answer_option_ids = [];
    supported &&= options.length > 0 && options.every(option => option.id != null);
  } else if (type === 'fill_in_blank') {
    const value = String(description || '');
    const tagged = (value.match(/<span\b[^>]*>/gi) || [])
      .filter(tag => /\bdata-id\b/.test(tag) && /class\s*=\s*["'][^"']*__blank__/.test(tag)).length;
    blankCount = Math.min(200, Number(subject.answer_number) ||
      tagged || (value.match(/__blank__+/g) || value.match(/__+/g) || []).length);
    supported &&= Number.isInteger(blankCount) && blankCount > 0;
    answer.answers = Array.from({ length: supported ? blankCount : 0 }, (_, sort) => ({ sort, content: '' }));
  } else if (type === 'short_answer') {
    answer.answer = '';
    answer.attachments = [];
  } else {
    supported = false;
  }
  return { subject, type, options, answer, supported, context };
}

function entries(paper) {
  function visit(subject, context) {
    if (composites.has(subject.type)) {
      const combined = [context, subject.description].filter(Boolean).join('\n\n');
      return children(subject).flatMap(child => visit(child, combined));
    }
    return [makeEntry(subject, context)];
  }
  return records(paper.subjects).flatMap(subject => {
    const nested = children(subject);
    if (nested.length && subject.type !== section && !composites.has(subject.type)) {
      return nested.flatMap(child => visit(child, subject.description));
    }
    return visit(subject, '');
  });
}

function limitations(paper, items) {
  const messages = new Set(items.filter(item => !item.supported && item.type !== section)
    .map(item => `不支持的题型：${item.type || '未知题型'}`));
  function visit(subject) {
    if (subject.type === 'media' || subject.settings?.has_audio || /<img\b/i.test(subject.description || '') ||
        records(subject.options).some(option => option.attachments?.length || (option.type && option.type !== 'text'))) {
      messages.add('终端无法完整呈现图片、音频或附件');
    }
    children(subject).forEach(visit);
  }
  records(paper.subjects).forEach(visit);
  return [...messages];
}

function instanceId(paper) {
  const id = Number(paper.exam_paper_instance_id ?? paper.instance_id);
  if (Number.isSafeInteger(id) && id > 0) return id;
  throw new CommandError('UPSTREAM_RESPONSE', '未取得有效试卷实例，请使用官方客户端。');
}

function hasAnswer(answer) {
  return Boolean(answer && (
    String(answer.answer || '').trim() || answer.answer_option_ids?.length ||
    records(answer.answers).some(part => String(part.content || '').trim()) ||
    answer.attachments?.length
  ));
}

function examPayload(items, instance) {
  return {
    exam_paper_instance_id: instance,
    subjects: items.filter(item => item.subject.id != null).map(item => item.answer),
    examFinished: items.every(item => !item.supported ||
      (!selectionTypes.has(item.type) && item.type !== 'short_answer') || hasAnswer(item.answer)),
  };
}

function savedAnswers(result) {
  for (const value of [result?.submission_data, result?.data, result]) {
    const answers = Array.isArray(value) ? value : value?.subjects ?? value?.answers;
    if (Array.isArray(answers)) {
      return new Map(records(answers).filter(answer => answer.subject_id != null)
        .map(answer => [String(answer.subject_id), answer]));
    }
  }
  return new Map();
}

function classroomPayload(flat, answers, instance, startedAt) {
  const subjects = flat.filter(subject => subject.type !== 'analysis' && subject.id != null).map(subject => {
    const answer = answers.get(String(subject.id));
    const result = { subject_id: subject.id };
    if (subject.type === 'fill_in_blank') {
      result.answers = hasAnswer(answer) ? records(answer.answers).map(({ sort, content }, index) => ({
        sort: sort ?? index, content: content ?? '',
      })) : [];
    } else if (subject.type === 'short_answer') {
      if (answer?.answer?.trim()) result.answer = answer.answer;
      if (Array.isArray(answer?.attachments) && answer.attachments.length) result.attachments = answer.attachments;
    } else {
      result.answer_option_ids = Array.isArray(answer?.answer_option_ids) ? answer.answer_option_ids : [];
    }
    return result;
  });
  return { subjects, exam_paper_instance_id: instance, exam_start_time: startedAt };
}

module.exports = {
  assertAvailable, assertUnrestricted, classroomPayload, entries, examOpen, examPayload, flatten,
  hasAnswer, instanceId, limitations, makeup, records, savedAnswers, selectionTypes,
};
