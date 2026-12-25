'use strict';

const { load } = require('cheerio');
const { CommandError, invalid, object } = require('../../core/errors');

const FIND = '/jsxsd/xspj/xspj_find.do?Ves632DSdyV=NEW_XSD_JXPJ';
const LIST = '/jsxsd/xspj/xspj_list.do';
const EDIT = '/jsxsd/xspj/xspj_edit.do';
const SAVE = '/jsxsd/xspj/xspj_save.do';
const SUBMIT = '/jsxsd/xspj/pltj_save.do';
const KEY = /^[\w-]{1,64}$/;
const FIELD = /^[\w.-]{1,128}$/;

function text(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function unexpected(message) {
  return new CommandError('UPSTREAM_RESPONSE', message);
}

function denied(message) {
  return new CommandError('JWC_ACTION_REJECTED', message, { exit: 4 });
}

function pageLink(value, base, expected) {
  if (typeof value !== 'string' || !value) return null;
  const popup = /^(?:javascript:\s*)?window\.open\(\s*(['"])([^'"]+)\1\s*(?:,[^<>]*)?\);?$/iu.exec(value.trim());
  let url;
  try {
    url = new URL(popup?.[2] ?? value, base);
  } catch {
    return null;
  }
  return url.origin === base.origin && url.pathname === expected && !url.username && !url.password && !url.hash
    ? url : null;
}

function rowLink($, row, base, expected) {
  const links = new Map();
  row.find('a').each((_, element) => {
    const anchor = $(element);
    for (const attribute of ['href', 'onclick']) {
      const link = pageLink(anchor.attr(attribute), base, expected);
      if (link) links.set(link.href, link);
    }
  });
  return links.size === 1 ? links.values().next().value : null;
}

function schoolRows($, table) {
  const headings = table.find('tr').first().find('th,td').map((_, cell) => text($(cell).text())).get();
  return table.find('tr').slice(1).toArray().flatMap(element => {
    const row = $(element);
    const cells = row.children('td');
    if (cells.length !== headings.length) return [];
    return [{ row, cell: (...names) => {
      const index = names.map(name => headings.indexOf(name)).find(value => value >= 0);
      return index === undefined ? '' : text(cells.eq(index).text());
    } }];
  });
}

function booleanStatus(value) {
  if (['是', '已评', '已评价', '已提交'].includes(value)) return true;
  if (['否', '未评', '未评价', '未提交'].includes(value)) return false;
  return null;
}

function readEvaluationBatches(html, url) {
  const $ = load(html);
  const table = $('table').filter((_, element) => {
    const headers = $(element).find('tr').first().text();
    return ['学年学期', '评价分类', '评价批次'].every(label => headers.includes(label));
  }).first();
  return schoolRows($, table).flatMap(({ row, cell }) => {
    const batch = cell('评价批次');
    if (!batch) return [];
    const link = rowLink($, row, url, LIST);
    const id = link?.searchParams.get('pj0502id');
    return [{
      term: cell('学年学期'), category: cell('评价分类'), batch,
      start_at: cell('开始时间'), end_at: cell('结束时间'),
      ...(id && KEY.test(id) && { id, link }),
    }];
  });
}

function multipartPage($) {
  const value = text($('body').text());
  const counts = [...value.matchAll(/共\s*(\d+)\s*页|(?:第|页次[:：]?)\s*\d+\s*\/\s*(\d+)\s*页?/gu)];
  return counts.some(match => Number(match[1] ?? match[2]) > 1) ||
    $('a[href], a[onclick], button[onclick], input[onclick]').toArray().some(element =>
      /^(下一页|下页|末页|尾页)$/.test(text($(element).text() || $(element).attr('value'))));
}

function courseRows($, url, batchId) {
  const table = $('#dataList');
  const headers = text(table.find('tr').first().text());
  if (table.length !== 1 || !/课程/.test(headers) || !/教师/.test(headers)) {
    throw unexpected('未识别评教课程列表，请在官方教务系统核对。');
  }
  return schoolRows($, table).flatMap(({ row, cell }) => {
    const course = cell('课程名称', '课程', '课程名');
    const teacher = cell('授课教师', '教师', '教师姓名');
    if (!course) return [];
    const link = rowLink($, row, url, EDIT);
    const lessonId = link?.searchParams.get('jx0404id');
    const teacherId = link?.searchParams.get('jx02id');
    const id = link?.searchParams.get('pj0502id') === batchId && KEY.test(lessonId ?? '') && KEY.test(teacherId ?? '')
      ? `${lessonId}:${teacherId}` : null;
    return [{
      id, course, teacher, course_code: cell('课程编号', '课程代码'),
      evaluated: booleanStatus(cell('是否评价', '是否已评', '是否评教', '是否评', '评价状态')),
      submitted: booleanStatus(cell('是否提交', '提交状态')),
      editable: Boolean(id && teacher && !/^(?:view|show)$/i.test(link.searchParams.get('type') ?? '')),
      link,
    }];
  });
}

function formRoute($, form, url, expected) {
  const action = form.attr('action')?.trim();
  const declared = pageLink(action, url, expected);
  const method = form.attr('method')?.toLowerCase();
  if ((method && method !== 'post') || (form.attr('enctype') && form.attr('enctype') !== 'application/x-www-form-urlencoded')) {
    throw unexpected('评教表单提交方式未识别，未发送请求。');
  }
  if (declared && !declared.search) return expected;
  if (!action || action === '#' || /^javascript:\s*(?:void\(0\))?;?$/i.test(action)) {
    const name = form.attr('id') || form.attr('name');
    const assignment = /\b(?:document\.)?(\w+)\.action\s*=\s*(['"])([^'"]+)\2/gu;
    const routes = $('script:not([src])').toArray().flatMap(element =>
      [...$(element).text().matchAll(assignment)].filter(match => match[1] === name).map(match => match[3]));
    if (new Set(routes).size === 1 && pageLink(routes[0], url, expected)?.search === '') return expected;
  }
  throw unexpected('未识别评教表单的官方提交地址，未发送请求。');
}

function active($, node) {
  return !$(node).is(':disabled') && !$(node).closest('fieldset[disabled]').length;
}

function hiddenFields($, form) {
  const fields = new URLSearchParams();
  form.find('input[type=hidden][name]').each((_, input) => {
    if (!active($, input)) return;
    const name = $(input).attr('name');
    if (!FIELD.test(name)) throw unexpected('未识别评教表单字段，未发送请求。');
    fields.append(name, $(input).attr('value') ?? '');
  });
  return fields;
}

function questionLabel($, radio) {
  const id = radio.attr('id');
  const associated = id && $('label[for]').filter((_, node) => $(node).attr('for') === id).first().text();
  if (text(associated)) return text(associated);
  if (text(radio.closest('label').text())) return text(radio.closest('label').text());
  const sibling = radio[0]?.nextSibling;
  return sibling?.type === 'text' ? text(sibling.data) : text(radio.next('span').text());
}

function readQuestions($, form, fields) {
  const groups = new Map();
  const controls = form.find('textarea, select, input').toArray().filter(node => active($, node));
  let comment = false;
  let commentRequired = false;
  for (const element of controls) {
    const node = $(element);
    const name = node.attr('name');
    const type = (node.attr('type') ?? 'text').toLowerCase();
    if (element.name === 'input' && ['hidden', 'submit', 'button', 'reset'].includes(type)) continue;
    if (element.name === 'textarea' && name === 'jynr' && !comment && !fields.has(name)) {
      comment = true;
      commentRequired = node.is('[required]');
      continue;
    }
    if (element.name !== 'input' || type !== 'radio' || !FIELD.test(name ?? '') || fields.has(name)) {
      throw unexpected('评教表单含不支持的控件，请在官方页面完成。');
    }
    const value = node.attr('value');
    const label = questionLabel($, node);
    if (!value || value.length > 128 || !label) throw unexpected('未识别评教选项，请在官方页面完成。');
    if (!groups.has(name)) {
      const row = node.closest('tr');
      const labelCell = row.children('td,th').filter((_, cell) => !$(cell).find('input[type=radio]').length);
      groups.set(name, { field: name, label: text(labelCell.last().text()), choices: [] });
    }
    const question = groups.get(name);
    if (question.choices.some(option => option.value === value)) throw unexpected('评教选项有重复值，未发送请求。');
    question.choices.push({ value, label });
  }
  const questions = [...groups.values()];
  if (!questions.length || questions.some(question => !question.label || question.choices.length < 2)) {
    throw unexpected('未识别完整的评教题目，请在官方页面完成。');
  }
  return { questions, accepts_comment: comment, comment_required: commentRequired };
}

function bindAnswers(fields, form, input) {
  if (!object(input) || !object(input.answers) || Object.keys(input).some(key => !['answers', 'comment'].includes(key))) {
    throw invalid('答案文件须包含 answers 对象，可选 comment。');
  }
  if (Object.keys(input.answers).length !== form.questions.length) throw invalid('请本人逐项选择全部题目，不得漏填或传入未知题目。');
  const choices = form.questions.map(question => {
    const answer = input.answers[question.field];
    const choice = question.choices.find(item => item.value === answer);
    if (!choice) throw invalid('有题目未选择，或所选项不属于当前问卷。');
    fields.append(question.field, choice.value);
    return { question: question.label, answer: choice.label };
  });
  const comment = Object.hasOwn(input, 'comment') ? input.comment : '';
  if (typeof comment !== 'string' || comment.length > 3000 ||
      (form.comment_required && !comment.trim()) || (!form.accepts_comment && Object.hasOwn(input, 'comment'))) {
    throw invalid('当前问卷不接受该评语，请查看问卷支持的字段；评语最多 3000 字符。');
  }
  if (form.accepts_comment) fields.append('jynr', comment);
  return { choices, comment };
}

function asPublic({ link, ...data }) {
  return data;
}

function evaluationWorkflow(client) {
  async function listing(batchId) {
    if (!KEY.test(batchId)) throw invalid('请输入 jwc evaluations 返回的评教批次 ID。');
    const current = await client.sendHtml(FIND);
    const matches = readEvaluationBatches(current.html, current.url).filter(item => item.id === batchId);
    if (matches.length !== 1) throw new CommandError('NOT_FOUND', '未找到唯一的可进入评教批次。', { exit: 3 });
    const [batch] = matches;
    const { html, url } = await client.sendHtml(batch.link);
    const $ = load(html);
    return { $, url, batch: asPublic(batch), courses: courseRows($, url, batchId), first_page_only: multipartPage($) };
  }

  function courseIn(list, id) {
    const matches = list.courses.filter(row => row.id === id);
    if (matches.length !== 1) throw new CommandError('NOT_FOUND', '未找到唯一的评教课程与教师。', { exit: 3 });
    return matches[0];
  }

  async function questionnaire(batchId, id) {
    const list = await listing(batchId);
    const course = courseIn(list, id);
    if (!course.editable || course.submitted !== false || course.evaluated !== false) {
      throw denied('该课程不可编辑、已填写/提交，或状态不明确；请到官方教务系统核对。');
    }
    const { html, url } = await client.sendHtml(course.link);
    const $ = load(html);
    const form = $('form').filter((_, candidate) => Boolean($(candidate).find('#table1').length));
    if (form.length !== 1) throw unexpected('未识别唯一评教问卷，请在官方页面完成。');
    const route = formRoute($, form, url, SAVE);
    const fields = hiddenFields($, form);
    const [lesson, teacher] = id.split(':');
    for (const [key, value] of Object.entries({ pj0502id: batchId, jx0404id: lesson, jx02id: teacher })) {
      if (fields.getAll(key).length !== 1 || fields.get(key) !== value) {
        throw unexpected('评教问卷与所选批次、课程或教师不一致，未发送请求。');
      }
    }
    return { route, fields, data: { batch: list.batch, course: asPublic(course), ...readQuestions($, form, fields) } };
  }

  async function writeAndVerify(route, fields, verify, details) {
    const unknown = () => new CommandError('JWC_EVALUATION_UNCONFIRMED',
      '无法确认评教写入结果，请先在官方页面核对，不要重试。', { details });
    try {
      await client.postForm(route, fields);
      if (await verify()) return;
    } catch {
      throw unknown();
    }
    throw unknown();
  }

  return {
    async courses(batchId) {
      const list = await listing(batchId);
      return { batch: list.batch, courses: list.courses.map(asPublic), first_page_only: list.first_page_only };
    },
    async show(batchId, id) {
      return (await questionnaire(batchId, id)).data;
    },
    async answer(batchId, id, input, options, review) {
      const { route, fields, data } = await questionnaire(batchId, id);
      const plan = { batch: data.batch, course: data.course, ...bindAnswers(fields, data, input) };
      if (options.dryRun) return { ...plan, dry_run: true };
      await review(plan);
      let course;
      await writeAndVerify(route, fields, async () => {
        course = courseIn(await listing(batchId), id);
        return course.evaluated === true || course.submitted === true;
      }, { stage: 'answer', batch_id: batchId, course_id: id });
      return { batch_id: batchId, course: asPublic(course), verified: true };
    },
    async submit(batchId, options, review) {
      const list = await listing(batchId);
      if (list.first_page_only || !list.courses.length ||
          list.courses.some(course => !course.id || !course.teacher || course.evaluated !== true || course.submitted === null) ||
          new Set(list.courses.map(course => course.id)).size !== list.courses.length) {
        throw denied('批次未全部填写、状态不明确或列表有多页；请在官方页面核对，不提交。');
      }
      const pending = list.courses.filter(course => !course.submitted);
      if (!pending.length) throw denied('该批次已提交，无需重复提交。');
      const form = list.$('form#form1');
      if (form.length !== 1 || !form.has('#dataList').length) throw unexpected('未识别批次提交表单。');
      if (form.find('textarea[name], select[name], input[name]:not([type=hidden],[type=submit],[type=button])')
        .toArray().some(node => active(list.$, node))) {
        throw unexpected('批次提交表单需要额外输入，请在官方页面完成。');
      }
      const route = formRoute(list.$, form, list.url, SUBMIT);
      const fields = hiddenFields(list.$, form);
      if (fields.getAll('pj0502id').length !== 1 || fields.get('pj0502id') !== batchId) {
        throw unexpected('批次表单与所选批次不一致，未发送请求。');
      }
      if (options.dryRun) return { batch: list.batch, pending: pending.map(asPublic), dry_run: true };
      await review({ batch: list.batch, pending: pending.map(asPublic) });
      await writeAndVerify(route, fields, async () => {
        const checked = await listing(batchId);
        return !checked.first_page_only && pending.every(course =>
          checked.courses.filter(item => item.id === course.id && item.submitted === true).length === 1);
      }, { stage: 'submit', batch_id: batchId });
      return { batch_id: batchId, submitted: pending.length, verified: true };
    },
  };
}

module.exports = { FIND, evaluationWorkflow, readEvaluationBatches };
