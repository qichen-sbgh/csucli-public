'use strict';

const { CommandError, object, positiveId } = require('../../core/errors');
const { requireList, requireObject } = require('../../core/http');
const {
  assertAvailable, assertUnrestricted, classroomPayload, entries, examOpen, examPayload, flatten,
  hasAnswer, instanceId, limitations, makeup, savedAnswers,
} = require('./paper');

async function temporary(client, route) {
  const data = await client.data(route, { allow: [404] });
  if (data === null) return null;
  const record = requireObject(data);
  return Object.keys(record).length ? record : null;
}

function stateUnknown(error) {
  if (error instanceof CommandError) {
    error.message += ' 请在官方客户端确认测验状态，过程中不会自动重试。';
  }
  return error;
}

function resolveExamAttempt(metadata, requestedId, now) {
  const responseId = Number(metadata.id);
  const parts = makeup(metadata);
  const makeupExam = parts?.exam;
  const record = parts?.record;
  const explicitMakeup = Boolean(makeupExam && (
    Number(makeupExam.id) === requestedId || Number(record.makeup_exam_id) === requestedId
  ));
  if (explicitMakeup) {
    if (record.has_submitted === true) {
      throw new CommandError('ASSESSMENT_UNAVAILABLE', '该补考已提交，不能再次参加。', { exit: 4 });
    }
    if (record.is_processing !== true) {
      throw new CommandError('ASSESSMENT_UNAVAILABLE', '当前补考未开放或已结束。', { exit: 4 });
    }
    return { examId: positiveId(makeupExam.id, '补考 ID'), metadata: makeupExam, isMakeup: true };
  }
  if (Number.isSafeInteger(responseId) && responseId !== requestedId && !makeupExam) {
    throw new CommandError('ASSESSMENT_UNAVAILABLE', '该补考当前未开放或不可用。', { exit: 4 });
  }
  if (examOpen(metadata, now) || !makeupExam) {
    return { examId: requestedId, metadata, isMakeup: false };
  }
  if (record.has_submitted === true) {
    throw new CommandError('ASSESSMENT_UNAVAILABLE', '该补考已提交，不能再次参加。', { exit: 4 });
  }
  if (record.is_processing !== true) {
    throw new CommandError('ASSESSMENT_UNAVAILABLE', '当前补考未开放或已结束。', { exit: 4 });
  }
  return { examId: positiveId(makeupExam.id, '补考 ID'), metadata: makeupExam, isMakeup: true };
}

async function takeExam(client, id, { now, ui }) {
  const current = now();
  const metadata = await client.get(`/api/exams/${id}`);
  const attempt = resolveExamAttempt(metadata, id, current);
  const path = `/api/exams/${attempt.examId}`;
  const draft = `${path}/submissions/storage`;
  assertAvailable(attempt.metadata, false, current);
  if (await temporary(client, draft)) throw new CommandError('DRAFT_EXISTS', '已有临时答卷，请使用官方客户端继续。');
  await ui.start(attempt.metadata, false);
  try {
    const paper = await client.get(`${path}/distribute`);
    assertUnrestricted(paper);
    const instance = instanceId(paper);
    const items = entries(paper);
    if (!items.some(item => item.supported)) {
      throw new CommandError('ASSESSMENT_UNSUPPORTED', '这份试卷没有可在终端作答的题目。');
    }
    await ui.review(limitations(paper, items));
    const existing = await temporary(client, draft);
    if (!existing) {
      await client.write(draft, { expected: [201], payload: examPayload(items, instance) });
      if (!await temporary(client, draft)) throw new CommandError('UPSTREAM_RESPONSE', '无法读取已创建的临时答卷。');
    }
    for (const item of items) {
      if (item.supported) await ui.answer(item);
      else if (item.type === 'paragraph_desc') ui.section(item);
    }
    const answered = items.filter(item => item.supported && hasAnswer(item.answer)).length;
    await ui.finish({ answered, total: items.filter(item => item.supported).length });
    await client.write(`${path}/submissions`, { expected: [201], payload: examPayload(items, instance) });
    let draftCleared = true;
    try {
      await client.write(draft, { method: 'DELETE' });
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      draftCleared = false;
      ui.note('交卷成功，但未能确认临时答卷已清理。请到官方客户端核对。');
    }
    return {
      exam_id: attempt.examId,
      requested_exam_id: id,
      makeup: attempt.isMakeup,
      answered,
      submitted: true,
      draft_cleared: draftCleared,
    };
  } catch (error) {
    throw stateUnknown(error);
  }
}

async function takeClassroom(client, id, { now, ui }) {
  const route = `/api/classroom/${id}`;
  const metadata = await client.get(`/api/classroom-exams/${id}`);
  assertAvailable(metadata, true, now());
  await ui.start(metadata, true);
  try {
    const paper = await client.get(`${route}/distribute`);
    assertUnrestricted(paper);
    const instance = instanceId(paper);
    const flat = flatten(paper);
    const status = await client.get(`/api/classrooms/${id}/subjects/status`, { allow: [404] });
    if (!status && metadata.is_quiz_control_by_subject) {
      throw new CommandError('UPSTREAM_RESPONSE', '无法确认教师开放了哪些题目。');
    }
    const statuses = new Map((status ? requireList(status, 'results') : [])
      .filter(record => record.id != null).map(record => [String(record.id), record]));
    const saved = savedAnswers(await client.get(`${route}/result`, { allow: [404] }));
    const flatIds = new Set(flat.map(subject => String(subject.id)));
    const questions = entries(paper).filter(item => flatIds.has(String(item.subject.id)));
    const available = questions.filter(item => {
      if (!item.supported) return false;
      const key = String(item.subject.id);
      const current = statuses.get(key);
      const state = object(current?.settings)?.status ?? object(item.subject.settings)?.status;
      return (state === 'start' || (state == null && !metadata.is_quiz_control_by_subject)) &&
        !item.subject.is_submitted && !item.subject.isSubmitted &&
        !current?.is_submitted && !current?.isSubmitted && !hasAnswer(saved.get(key));
    });
    const messages = limitations(paper, questions);
    if (!available.length) {
      messages.forEach(ui.note);
      return { classroom_id: id, available: 0, submitted: 0 };
    }
    await ui.review(messages);
    const started = now().toISOString();
    let submitted = 0;
    for (const item of available) {
      await ui.answer(item);
      if (!hasAnswer(item.answer)) continue;
      const subject = positiveId(item.subject.id, '题目 ID');
      await ui.submitSubject();
      const answers = new Map(saved);
      answers.set(String(subject), item.answer);
      await client.write(`${route}/submit/${subject}`, {
        payload: classroomPayload(flat, answers, instance, started),
      });
      saved.set(String(subject), item.answer);
      submitted += 1;
      ui.note('已提交此题。');
    }
    return { classroom_id: id, available: available.length, submitted };
  } catch (error) {
    throw stateUnknown(error);
  }
}

module.exports = { takeClassroom, takeExam };
