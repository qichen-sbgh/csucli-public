'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { load } = require('cheerio');
const { CommandError, invalid } = require('../../core/errors');
const { discardBody } = require('../../core/http');
const { BASE_URL } = require('./session');

const HOME_PATH = '/jsxsd/framework/xsMain.jsp';
const LOGIN_MARKERS = /(?:name=["']?frmloginZndx|id=["']?userAccount|id=["']?userPassword|统一身份认证平台)/;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const DAY_ORDER = { 星期一: 1, 星期二: 2, 星期三: 3, 星期四: 4, 星期五: 5, 星期六: 6, 星期日: 7 };

function authExpired() {
  return new CommandError('AUTH_EXPIRED', '教务系统会话已失效，请运行 csucli jwc login 重新登录。', { exit: 4 });
}

function upstreamError(status) {
  if (status === 401 || status === 403) return authExpired();
  if (status === 404) return new CommandError('NOT_FOUND', '未找到教务系统页面。', { exit: 3, status });
  if (status === 429) return new CommandError('RATE_LIMITED', '教务系统请求过于频繁，请稍后再试。', { status });
  if (status >= 500) return new CommandError('UPSTREAM_ERROR', '教务系统暂时不可用。', { status });
  return new CommandError('UPSTREAM_ERROR', '教务系统未接受请求。', { status });
}

function text(value) {
  return String(value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function weekActive(spec, week) {
  if (!Number.isSafeInteger(week) || week < 1) return false;
  const re = /([0-9,\-–—－~]+)\s*(?:\(([^)]*)\))?/g;
  let match;
  while ((match = re.exec(String(spec || '')))) {
    const rangesText = match[1].replace(/[–—－~]/g, '-');
    if (!/\d/.test(rangesText)) continue;
    const qualifier = match[2] || '';
    const parity = qualifier.includes('单') ? 1 : qualifier.includes('双') ? 0 : null;
    if (parity !== null && week % 2 !== parity) continue;
    for (const range of rangesText.split(',')) {
      const parts = range.split('-').map(Number).filter(Number.isFinite);
      if (!parts.length) continue;
      const start = parts[0];
      const end = parts.length > 1 ? parts[1] : start;
      if (week >= start && week <= end) return true;
    }
  }
  return false;
}

function tableByHeaders($, required) {
  let table = null;
  $('table').each((_, candidate) => {
    if (table) return;
    const ths = $(candidate).find('th').map((__, th) => text($(th).text())).get();
    if (required.every(header => ths.includes(header))) table = $(candidate);
  });
  if (!table) return null;
  return table;
}

function tableRecords($, table) {
  if (!table) return [];
  const headers = table.find('th').map((_, th) => text($(th).text())).get();
  const records = [];
  table.find('tr').slice(1).each((_, row) => {
    const cells = $(row).find('td');
    if (!cells.length) return;
    const record = { cells };
    headers.forEach((header, index) => {
      record[header] = cells[index] ? text($(cells[index]).text()) : '';
    });
    records.push(record);
  });
  return records;
}

function spacedText($, node) {
  const clone = $(node).clone();
  clone.find('br').replaceWith(' ');
  clone.find('p, div').each((_, element) => {
    $(element).append(' ');
  });
  return text(clone.text());
}

function actionMessage(html) {
  const alerts = [...String(html || '').matchAll(/alert\(\s*['"]([^'"]*)['"]\s*\)/g)]
    .map(match => match[1].trim())
    .filter(Boolean);
  if (alerts.length) return alerts.join('；');
  const $ = load(String(html || ''));
  $('script,style').remove();
  return text($('body').text()).slice(0, 300);
}

function rejectIfFailed(message, label) {
  if (/(失败|错误|不能|不允许|已存在|已申请|无效|异常|未到|不在|error|fail)/i.test(message) &&
      !/成功/.test(message)) {
    throw new CommandError('JWC_ACTION_REJECTED', message || `${label}被教务系统拒绝。`, { exit: 4 });
  }
  return message || `${label}已提交，请在官方教务系统核对结果。`;
}

class JwcClient {
  constructor(request, session) {
    this.request = request;
    this.session = session;
  }

  headers() {
    return new Headers({
      Cookie: this.session.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; '),
      Accept: 'text/html,application/xhtml+xml',
      Referer: `${BASE_URL}${HOME_PATH}`,
    });
  }

  async sendHtml(path, { method = 'GET', form, referer } = {}) {
    let url = new URL(path, BASE_URL);
    if (url.origin !== BASE_URL || url.username || url.password) {
      throw new CommandError('UPSTREAM_DESTINATION', '请求地址不属于 CSU 教务系统。');
    }
    let verb = method;
    let body;
    const headers = this.headers();
    if (referer) headers.set('Referer', referer);
    if (form !== undefined) {
      verb = 'POST';
      headers.set('Content-Type', 'application/x-www-form-urlencoded; charset=UTF-8');
      body = form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString();
    }
    for (let hop = 0; hop < 6; hop += 1) {
      const response = await this.request(url, { method: verb, headers, body });
      if (REDIRECTS.has(response.status)) {
        const location = response.headers.get('location');
        await discardBody(response);
        if (!location) throw new CommandError('UPSTREAM_RESPONSE', '教务系统重定向缺少地址。');
        const next = new URL(location, url);
        if (next.origin !== BASE_URL) {
          if (next.origin === 'https://ca.csu.edu.cn') throw authExpired();
          throw new CommandError('UPSTREAM_REDIRECT_BLOCKED', '教务系统返回了意外跳转，已停止请求。');
        }
        if (['/', '/index.jsp', '/jsxsd/', '/jsxsd/index.jsp'].includes(next.pathname)) throw authExpired();
        url = next;
        verb = 'GET';
        body = undefined;
        continue;
      }
      const html = await response.text();
      if (response.status === 401 || response.status === 403) throw authExpired();
      if (!response.ok) throw upstreamError(response.status);
      if (LOGIN_MARKERS.test(html)) throw authExpired();
      return { html, url };
    }
    throw new CommandError('UPSTREAM_RESPONSE', '教务系统重定向次数超过限制。');
  }

  async profile() {
    const { html } = await this.sendHtml(HOME_PATH);
    const $ = load(html);
    const loginNode = $('#Top1_divLoginName').clone();
    loginNode.find('a, ul, li').remove();
    const login = text(loginNode.text());
    if (login) {
      const match = login.match(/^(.*?)[（(]\s*([^()（）]+)\s*[)）]\s*$/);
      if (match && match[1].trim()) return { name: match[1].trim(), student_id: match[2].trim() };
    }
    const { html: detailHtml } = await this.sendHtml('/jsxsd/grsz/grsz_xggrxx.do?Ves632DSdyV=NEW_XSD_WDZM');
    const detail = load(detailHtml);
    const name = text(detail('input[name=realName]').attr('value'));
    const studentId = text(detail('input[name=account]').attr('value'));
    if (!name || !studentId) {
      throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回有效的个人信息。');
    }
    return { name, student_id: studentId };
  }

  async terms() {
    const { html } = await this.sendHtml('/jsxsd/kscj/cjcx_list?Ves632DSdyV=NEW_XSD_WDCJ');
    const $ = load(html);
    const terms = [];
    $('#xnxq01id option').each((_, option) => {
      const value = text($(option).attr('value'));
      if (value && !terms.includes(value)) terms.push(value);
    });
    return terms;
  }

  async grades(term) {
    const requestedTerm = term === undefined ? '' : String(term).trim();
    const { html } = requestedTerm
      ? await this.sendHtml('/jsxsd/kscj/cjcx_list', { method: 'POST', form: { xnxq01id: requestedTerm } })
      : await this.sendHtml('/jsxsd/kscj/cjcx_list?Ves632DSdyV=NEW_XSD_WDCJ');
    const $ = load(html);
    const grades = [];
    $('#dataList tr').each((_, row) => {
      const cells = $(row).find('td');
      if (cells.length < 10) return;
      const cell = index => text($(cells[index]).text());
      const rawCourse = cell(4);
      if (!rawCourse) return;
      const match = rawCourse.match(/^\[([^\]]+)\]\s*(.*)$/);
      const courseCode = match ? match[1].trim() : '';
      const courseName = match ? match[2].trim() : rawCourse;
      if (!courseName) return;
      const creditsText = cell(6);
      const credits = /^\d+(?:\.\d+)?$/.test(creditsText) ? Number(creditsText) : creditsText;
      grades.push({
        first_term: cell(2),
        earned_term: cell(3),
        course_code: courseCode,
        course_name: courseName,
        score: cell(5),
        credits,
        attribute: cell(7),
        nature: cell(8),
        acquire: cell(9),
      });
    });
    return { term: requestedTerm || 'all', total: grades.length, grades };
  }

  async timetable({ term, week } = {}) {
    let weekNumber = null;
    if (week !== undefined && week !== null && week !== '') {
      const rawWeek = String(week).trim();
      if (!/^\d+$/.test(rawWeek)) throw invalid('week 必须是 1 到 60 的整数。');
      weekNumber = Number(rawWeek);
      if (weekNumber < 1 || weekNumber > 60) throw invalid('week 必须是 1 到 60 的整数。');
    }
    const requestedTerm = term === undefined || term === null ? '' : String(term).trim();
    const { html } = requestedTerm
      ? await this.sendHtml('/jsxsd/xskb/xskb_list.do?Ves632DSdyV=NEW_XSD_WDKB', {
        method: 'POST',
        form: { xnxq01id: requestedTerm, zc: '', cj0701id: '', demo: '' },
      })
      : await this.sendHtml('/jsxsd/xskb/xskb_list.do?Ves632DSdyV=NEW_XSD_WDKB');
    const $ = load(html);
    const selectedTerm = text($('select[name=xnxq01id] option[selected]').attr('value'));
    const resolvedTerm = requestedTerm || selectedTerm || null;
    let grid = null;
    $('#kbtable').each((_, table) => {
      if (grid) return;
      const firstRow = $(table).find('tr').first();
      if (/星期/.test(firstRow.text())) grid = $(table);
    });
    if (!grid) throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回课表。');
    const headerCells = grid.find('tr').first().find('th');
    const dayNames = [];
    headerCells.each((index, cell) => {
      if (index > 0) dayNames.push(text($(cell).text()));
    });
    const courses = [];
    grid.find('tr').slice(1).each((_, row) => {
      const periodLabel = text($(row).find('th').first().text());
      const numbers = periodLabel.match(/\d+/g);
      if (!numbers) return;
      const startPeriod = Number(numbers[0]);
      const endPeriod = Number(numbers[1] ?? numbers[0]);
      $(row).find('td').each((column, cell) => {
        const day = dayNames[column] || null;
        $(cell).find('.kbcontent').each((_, block) => {
          const info = {};
          $(block).find('font[title]').each((__, font) => {
            info[$(font).attr('title')] = text($(font).text());
          });
          const clone = $(block).clone();
          clone.find('font, br').remove();
          const courseName = text(clone.text());
          if (!courseName) return;
          const weeks = info['周次(节次)'] || '';
          const teacher = info['老师'] || '';
          const classroom = info['教室'] || '';
          if (weekNumber !== null && !weekActive(weeks, weekNumber)) return;
          courses.push({
            day,
            start_period: startPeriod,
            end_period: endPeriod,
            course_name: courseName,
            teacher,
            weeks,
            classroom,
          });
        });
      });
    });
    courses.sort((left, right) => (DAY_ORDER[left.day] ?? 9) - (DAY_ORDER[right.day] ?? 9) ||
      left.start_period - right.start_period);
    return { term: resolvedTerm, week: weekNumber, total: courses.length, courses };
  }

  async exams({ term, stage } = {}) {
    let stageCode = '';
    let stageLabel = '';
    if (stage !== undefined && stage !== null && String(stage).trim() !== '') {
      const raw = String(stage).trim();
      const codes = { 期初: '1', 期中: '2', 期末: '3', 1: '1', 2: '2', 3: '3' };
      const labels = { 1: '期初', 2: '期中', 3: '期末' };
      stageCode = codes[raw] || '';
      if (!stageCode) throw invalid('考试阶段只能是 期初、期中、期末 或 1、2、3。');
      stageLabel = labels[stageCode];
    }
    let targetTerm = term === undefined || term === null ? '' : String(term).trim();
    if (!targetTerm) {
      const { html: queryHtml } = await this.sendHtml('/jsxsd/xsks/xsksap_query?Ves632DSdyV=NEW_XSD_KSBM');
      const query = load(queryHtml);
      targetTerm = text(query('#xnxqid option[selected]').attr('value')) ||
        text(query('#xnxqid option').first().attr('value'));
    }
    if (!targetTerm) throw new CommandError('UPSTREAM_RESPONSE', '无法确定考试安排的学年学期。');
    const { html } = await this.sendHtml('/jsxsd/xsks/xsksap_list', {
      method: 'POST',
      form: { xnxqid: targetTerm, xqlb: stageCode, xqlbmc: stageLabel },
    });
    const $ = load(html);
    let table = null;
    $('table').each((_, candidate) => {
      const headers = $(candidate).find('th');
      if (headers.length && headers.text().includes('考试时间')) table = $(candidate);
    });
    const exams = [];
    if (table) {
      const indexes = {};
      table.find('tr').first().find('th').each((index, header) => {
        indexes[text($(header).text())] = index;
      });
      table.find('tr').slice(1).each((_, row) => {
        const cells = $(row).find('td');
        if (!cells.length) return;
        const cell = name => indexes[name] === undefined ? '' : text($(cells[indexes[name]]).text());
        const courseName = cell('课程名称');
        if (!courseName) return;
        exams.push({
          stage: cell('考试阶段'),
          session: cell('考试场次'),
          course_code: cell('课程编号'),
          course_name: courseName,
          time: cell('考试时间'),
          room: cell('考场'),
          seat: cell('座位号'),
          ticket_no: cell('准考证号'),
          note: cell('备注说明'),
        });
      });
    }
    return { term: targetTerm, stage: stageLabel || 'all', total: exams.length, exams };
  }

  async card() {
    const { html } = await this.sendHtml('/jsxsd/grxx/xsxx');
    const $ = load(html);
    let table = null;
    $('table').each((_, candidate) => {
      if (!table && /学\s*籍\s*卡\s*片/.test($(candidate).text())) table = $(candidate);
    });
    if (!table) throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回学籍卡片。');
    const rows = table.find('tr').filter((_, row) => $(row).closest('table')[0] === table[0]);
    const pairs = [];
    let inSection = false;
    rows.each((_, row) => {
      const cells = $(row).find('td,th').map((__, cell) => text($(cell).text())).get();
      const nonEmpty = cells.filter(Boolean);
      if (!nonEmpty.length) return;
      if (nonEmpty.length === 1) {
        const compact = nonEmpty[0].replace(/\s+/g, '');
        if (/简历|家庭成员|学籍变动|大类分流|班级调整|交流学习/.test(compact)) inSection = true;
        return;
      }
      const joined = nonEmpty.join(' ');
      if (/[：:]/.test(joined)) {
        for (const cell of nonEmpty) {
          if (!/[：:]/.test(cell)) continue;
          for (const part of cell.split(/\s+(?=[^\s：:]{1,12}[：:])/)) {
            const index = part.search(/[：:]/);
            if (index > 0) pairs.push({ label: part.slice(0, index).trim(), value: part.slice(index + 1).trim() });
          }
        }
        return;
      }
      if (inSection) return;
      for (let index = 0; index + 1 < cells.length; index += 2) {
        if (!cells[index]) continue;
        pairs.push({ label: cells[index], value: cells[index + 1] || '' });
      }
    });
    const find = label => pairs.find(pair => pair.label === label)?.value || '';
    return {
      name: find('姓名'),
      student_id: find('学号'),
      department: find('院系'),
      major: find('专业'),
      class_name: find('班级'),
      fields: pairs.filter(pair => pair.label && pair.label !== '打印日期'),
    };
  }

  async courses(term) {
    const requestedTerm = term === undefined || term === null ? '' : String(term).trim();
    const { html } = requestedTerm
      ? await this.sendHtml('/jsxsd/xsxk/xkjg_list', { method: 'POST', form: { xnxq01id: requestedTerm } })
      : await this.sendHtml('/jsxsd/xsxk/xkjg_list');
    const $ = load(html);
    const selected = text($('select[name=xnxq01id] option[selected]').attr('value'));
    const resolvedTerm = requestedTerm || selected || null;
    const courses = [];
    $('table').each((_, table) => {
      const ths = $(table).find('th').map((__, th) => text($(th).text())).get();
      if (!ths.includes('课程编码') || !ths.includes('课程名称') || !ths.includes('授课教师')) return;
      const indexOf = name => ths.indexOf(name);
      $(table).find('tr').slice(1).each((__, row) => {
        const cells = $(row).find('td');
        if (!cells.length) return;
        const value = name => indexOf(name) === -1 ? '' : text($(cells[indexOf(name)]).text());
        const courseName = value('课程名称');
        if (!courseName) return;
        courses.push({
          course_code: value('课程编码'),
          course_name: courseName,
          teacher: value('授课教师'),
          class_name: value('教学班名称'),
          time_place: value('上课时间地点'),
          campus: value('教学校区'),
          selection_type: value('选课性质'),
        });
      });
    });
    return { term: resolvedTerm, total: courses.length, courses };
  }

  async calendar(term) {
    const requestedTerm = term === undefined || term === null ? '' : String(term).trim();
    const { html } = requestedTerm
      ? await this.sendHtml('/jsxsd/jxzl/jxzl_query?Ves632DSdyV=NEW_XSD_WDZM', {
        method: 'POST', form: { xnxq01id: requestedTerm },
      })
      : await this.sendHtml('/jsxsd/jxzl/jxzl_query?Ves632DSdyV=NEW_XSD_WDZM');
    const $ = load(html);
    const selected = text($('select[name=xnxq01id] option[selected]').attr('value'));
    const resolvedTerm = requestedTerm || selected || null;
    const weeks = [];
    $('table').each((_, table) => {
      const headerRow = $(table).find('tr').first();
      if (!/星期/.test(headerRow.text())) return;
      const headers = headerRow.find('th').map((__, th) => text($(th).text())).get();
      $(table).find('tr').slice(1).each((__, row) => {
        const cells = $(row).find('td');
        if (cells.length < 8) return;
        const weekText = text($(cells[0]).text());
        if (!/^\d+$/.test(weekText)) return;
        const days = [];
        for (let index = 1; index <= 7 && index < cells.length; index += 1) {
          const cell = $(cells[index]);
          const title = cell.attr('title') || '';
          const match = title.match(/(\d{4})年(\d{2})月(\d{2})/);
          days.push({
            day: headers[index] ? headers[index].replace(/\s+/g, '') : null,
            date: match ? `${match[1]}-${match[2]}-${match[3]}` : text(cell.text()),
          });
        }
        const noteIndex = headers.findIndex(header => header.replace(/\s+/g, '') === '备注');
        weeks.push({
          week: Number(weekText),
          days,
          note: noteIndex >= 0 && cells[noteIndex] ? text($(cells[noteIndex]).text()) : '',
        });
      });
    });
    return { term: resolvedTerm, total: weeks.length, weeks };
  }

  async notices({ limit = 20, start = 0 } = {}) {
    const { html } = await this.sendHtml('/jsxsd/ggly/ysgg_query?Ves632DSdyV=NEW_JSD_WDZM');
    const $ = load(html);
    const table = tableByHeaders($, ['标题', '发送时间']);
    if (!table) throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回公告列表。');
    const records = tableRecords($, table);
    const notices = records.map(record => {
      const title = record['标题'];
      if (!title) return null;
      let id = '';
      let actionUrl = '';
      record.cells.each((_, cell) => {
        const link = $(cell).find('a').first();
        if (!link.length) return;
        const combined = `${link.attr('href') || ''} ${link.attr('onclick') || ''}`;
        const match = combined.match(/ggid[=:]?([A-Za-z0-9]{8,})/) || combined.match(/ggly_show\?ggid=([A-Za-z0-9]+)/);
        if (match) id = match[1];
        const urlMatch = combined.match(/['"](\/jsxsd\/[^'"]+)['"]/);
        if (urlMatch) actionUrl = urlMatch[1];
      });
      return {
        id,
        title,
        category: record['类别'] || '',
        publisher: record['发送人'] || '',
        published_at: record['发送时间'] || '',
        action_url: actionUrl,
      };
    }).filter(Boolean);
    return { total: notices.length, start, limit, notices: notices.slice(start, start + limit) };
  }

  async notice(id) {
    const cleanId = String(id ?? '').trim();
    if (!/^[A-Za-z0-9]{1,128}$/.test(cleanId)) throw invalid('公告 ID 格式无效。');
    const { html } = await this.sendHtml(`/jsxsd/ggly/ggly_show?ggid=${encodeURIComponent(cleanId)}`);
    const $ = load(html);
    $('script,style').remove();
    const table = $('table').filter((_, candidate) => $(candidate).text().includes('发布类别')).first();
    const rows = table.length ? table.find('tr') : $('body').find('tr');
    let title = '';
    let content = '';
    let metaText = '';
    const links = [];
    if (table.length && rows.length >= 2) {
      title = text(rows.eq(0).text());
      const contentCell = rows.eq(1);
      contentCell.find('a[href]').each((_, anchor) => {
        const href = $(anchor).attr('href') || '';
        if (/^https?:\/\//.test(href)) links.push({ text: text($(anchor).text()), url: href });
      });
      content = spacedText($, contentCell);
      metaText = rows.length >= 3 ? spacedText($, rows.eq(2)) : '';
    } else {
      const bodyText = text($('body').text());
      const match = bodyText.match(/^(.*?)\s*发布类别/);
      title = match ? match[1].trim() : '';
      content = bodyText;
      metaText = bodyText;
    }
    const category = metaText.match(/发布类别[：:]\s*([^\s]+)/)?.[1] || '';
    const publisher = metaText.match(/发\s*布\s*人[：:]\s*([^\s]+)/)?.[1] || '';
    const publishedAt = metaText.match(/发布时间[：:]\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/)?.[1] || '';
    const validPeriod = metaText.match(/有\s*效\s*期[：:]\s*(.+)$/)?.[1]?.trim() || '';
    return {
      id: cleanId,
      title,
      category,
      publisher,
      published_at: publishedAt,
      valid_period: validPeriod,
      content,
      links,
    };
  }

  async program() {
    const { html } = await this.sendHtml('/jsxsd/pyfa/pyfazd_query?Ves632DSdyV=NEW_XSD_PYGL');
    const $ = load(html);
    const title = text($('caption').filter((_, caption) => /培养方案/.test($(caption).text())).first().text());
    const bodyText = text($('body').text());
    const minMatch = bodyText.match(/最低修满\s*([\d.]+)\s*学分/);
    let courseTable = null;
    $('table').each((_, candidate) => {
      if (courseTable) return;
      const headers = $(candidate).find('tr').first().find('td,th').map((__, cell) => text($(cell).text())).get();
      if (headers.includes('课程编号') && headers.includes('学分要求')) courseTable = $(candidate);
    });
    const courses = [];
    const requirements = [];
    if (courseTable) {
      courseTable.find('tr').slice(1).each((_, row) => {
        const values = $(row).find('td').map((__, cell) => text($(cell).text())).get();
        if (values.length >= 9) {
          const creditsText = values[5];
          courses.push({
            category: values[0],
            subcategory: values[1],
            course_code: values[2],
            course_name: values[3],
            attribute: values[4],
            credits: /^\d+(?:\.\d+)?$/.test(creditsText) ? Number(creditsText) : creditsText,
            hours: values[6],
            term: values[7],
            requirement: values[8],
          });
        } else if (values.length === 4 && values[0]) {
          requirements.push({
            category: values[0],
            item: values[1],
            description: values[2],
            requirement: values[3],
          });
        }
      });
    }
    return {
      title,
      min_credits: minMatch ? Number(minMatch[1]) : null,
      requirements,
      total: courses.length,
      courses,
    };
  }

  async selections() {
    const { html } = await this.sendHtml('/jsxsd/xsxk/xklc_list?Ves632DSdyV=NEW_XSD_WDXK');
    const $ = load(html);
    const table = tableByHeaders($, ['学年学期', '选课名称', '选课开始时间', '选课结束时间']);
    const rounds = tableRecords($, table).map(record => ({
      term: record['学年学期'] || '',
      name: record['选课名称'] || '',
      start_at: record['选课开始时间'] || '',
      end_at: record['选课结束时间'] || '',
    }));
    return { total: rounds.length, rounds };
  }

  async evaluations() {
    const { html } = await this.sendHtml('/jsxsd/xspj/xspj_find.do?Ves632DSdyV=NEW_XSD_JXPJ');
    const $ = load(html);
    const table = tableByHeaders($, ['学年学期', '评价分类', '评价批次']);
    const evaluations = tableRecords($, table).map(record => ({
      term: record['学年学期'] || '',
      category: record['评价分类'] || '',
      batch: record['评价批次'] || '',
      start_at: record['开始时间'] || '',
      end_at: record['结束时间'] || '',
    }));
    return { total: evaluations.length, evaluations };
  }

  async thesis() {
    const topicsHtml = (await this.sendHtml('/jsxsd/bysj/xsxt.do?Ves632DSdyV=NEW_XSD_WDBYSJ')).html;
    const selectedHtml = (await this.sendHtml('/jsxsd/bysj/xsxt1.do')).html;
    const scoresHtml = (await this.sendHtml('/jsxsd/bysj/bydbcj.do')).html;
    const $topics = load(topicsHtml);
    const $selected = load(selectedHtml);
    const $scores = load(scoresHtml);
    const topics = tableRecords($topics, tableByHeaders($topics, ['设计(论文)题目', '年度']))
      .map(record => ({
        year: record['年度'] || '',
        title: record['设计(论文)题目'] || '',
        department: record['院系'] || '',
        teacher: record['指导老师'] || '',
        rank: record['职称'] || '',
        selected: record['是否选中'] || '',
        selected_count: record['已选人数'] || '',
        preference: record['第几志愿'] || '',
      }));
    const selected = tableRecords($selected, tableByHeaders($selected, ['设计(论文)题目', '年度']))
      .map(record => ({
        year: record['年度'] || '',
        title: record['设计(论文)题目'] || '',
        department: record['院系'] || '',
        teacher: record['指导老师'] || '',
        rank: record['职称'] || '',
        selected: record['是否选中'] || '',
        selected_count: record['已选人数'] || '',
      }));
    const scores = tableRecords($scores, tableByHeaders($scores, ['设计(论文)题目', '届别']))
      .map(record => ({
        year: record['届别'] || '',
        title: record['设计(论文)题目'] || '',
        teacher: record['指导老师'] || '',
        teacher_score: record['指导老师评定成绩'] || '',
        reviewer_score: record['评阅人评定成绩'] || '',
        defense_score: record['答辩总评成绩'] || '',
        final_score: record['最终评定成绩'] || '',
      }));
    return {
      topics: { total: topics.length, items: topics },
      selected: { total: selected.length, items: selected },
      scores: { total: scores.length, items: scores },
    };
  }

  async warnings() {
    const { html } = await this.sendHtml('/jsxsd/xsxj/xsyjxx.do');
    const $ = load(html);
    const table = tableByHeaders($, ['预警学期', '预警名称']);
    const warnings = tableRecords($, table).map(record => ({
      term: record['预警学期'] || '',
      name: record['预警名称'] || '',
      condition: record['预警条件'] || '',
      result: record['处理结果'] || '',
      tip: record['提示信息'] || '',
      object: record['对象名称'] || '',
      actual: record['实际值'] || '',
    }));
    return { total: warnings.length, warnings };
  }

  async records() {
    const { html } = await this.sendHtml('/jsxsd/xsxj/xsydxx.do');
    const $ = load(html);
    const table = tableByHeaders($, ['原班级', '异动类别', '终审状态']);
    const records = tableRecords($, table).map(record => ({
      old_class: record['原班级'] || '',
      old_status: record['原学籍'] || '',
      new_college: record['新学院'] || '',
      new_major: record['新专业'] || '',
      new_class: record['新班级'] || '',
      new_status: record['新学籍'] || '',
      new_state: record['新状态'] || '',
      change_type: record['异动类别'] || '',
      final_status: record['终审状态'] || '',
    }));
    return { total: records.length, records };
  }

  async exchange() {
    const { html } = await this.sendHtml('/jsxsd/gwjlsgl/jlxm_find.do?Ves632DSdyV=NEW_XSD_GWJLSQ');
    const $ = load(html);
    const table = tableByHeaders($, ['学年学期', '项目编号', '项目名称']);
    const projects = tableRecords($, table).map(record => ({
      term: record['学年学期'] || '',
      project_code: record['项目编号'] || '',
      project_name: record['项目名称'] || '',
      category: record['项目类别'] || '',
      school: record['学校'] || '',
      status: record['状态'] || '',
    }));
    return { total: projects.length, projects };
  }

  async research() {
    const { html: yearHtml } = await this.sendHtml('/jsxsd/xskyxl/tokyxlNd.do?Ves632DSdyV=NEW_XSD_KYXLXMBM');
    const $year = load(yearHtml);
    const years = [];
    $year('select[name=nd] option').each((_, option) => {
      const value = text($year(option).attr('value'));
      if (value && !years.includes(value)) years.push(value);
    });
    const { html } = await this.sendHtml('/jsxsd/xskyxl/kfxm_list.do');
    const $ = load(html);
    const table = tableByHeaders($, ['项目申报年度', '项目名称']);
    const projects = tableRecords($, table).map(record => ({
      leader: record['项目负责人'] || '',
      year: record['项目申报年度'] || '',
      name: record['项目名称'] || '',
      capacity: record['可接受人数'] || '',
      remaining: record['剩余容量'] || '',
      preference: record['志愿'] || '',
    }));
    return { years, total: projects.length, projects };
  }

  async classes({ term, keyword = '', start = 0, limit = 50 } = {}) {
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    const { html } = await this.sendHtml(
      `/KbctjcAction.do?method=querybj&xnxq01id=${encodeURIComponent(resolvedTerm)}`,
      { method: 'POST', form: {} },
    );
    const all = [...String(html).matchAll(/xx04id\s*:\s*['"]([^'"]+)['"]\s*,\s*bj\s*:\s*['"]([^'"]+)['"]/g)]
      .map(match => ({ id: match[1], name: match[2] }));
    const lower = String(keyword ?? '').trim().toLowerCase();
    const matched = lower ? all.filter(item => item.name.toLowerCase().includes(lower)) : all;
    return {
      term: resolvedTerm,
      total: matched.length,
      start,
      limit,
      classes: matched.slice(start, start + limit),
    };
  }

  async classTimetable({ className, term, week } = {}) {
    const reference = String(className ?? '').trim();
    if (!reference) throw invalid('必须提供班级名称或班级 ID。');
    let weekNumber = null;
    if (week !== undefined && week !== null && week !== '') {
      const rawWeek = String(week).trim();
      if (!/^\d+$/.test(rawWeek)) throw invalid('week 必须是 1 到 60 的整数。');
      weekNumber = Number(rawWeek);
      if (weekNumber < 1 || weekNumber > 60) throw invalid('week 必须是 1 到 60 的整数。');
    }
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    let classId;
    let resolvedName = reference;
    if (/^[A-Fa-f0-9]{32}$/.test(reference)) {
      classId = reference;
      const all = await this.classes({ term: resolvedTerm, limit: 100000 });
      const found = all.classes.find(item => item.id.toLowerCase() === reference.toLowerCase());
      if (found) resolvedName = found.name;
      else resolvedName = null;
    } else {
      const list = await this.classes({ term: resolvedTerm, keyword: reference, limit: 100000 });
      const exact = list.classes.find(item => item.name === reference) ||
        list.classes.find(item => item.name.toLowerCase() === reference.toLowerCase());
      if (!exact) {
        const names = list.classes.slice(0, 8).map(item => item.name).join('、');
        throw new CommandError('NOT_FOUND', `未找到班级：${reference}${names ? `（相近：${names}）` : ''}`, { exit: 3 });
      }
      classId = exact.id;
      resolvedName = exact.name;
    }
    const { html } = await this.sendHtml('/jiaowu/pkgl/llsykb/llsykb_kb.jsp', {
      method: 'POST',
      form: {
        type: 'xx04', xx04id: classId, isview: '1', xnxq01id: resolvedTerm, zc: '',
        sfFD: '1', sfBZ: '1', xsfl: '1', xx04mc: resolvedName || '', bjbh: resolvedName || '', kbtype: 'xx04',
      },
    });
    const $ = load(html);
    let grid = null;
    $('table').each((_, table) => {
      if (!grid && /星期/.test($(table).find('tr').first().text())) grid = $(table);
    });
    if (!grid) throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回班级课表。');
    const headerCells = grid.find('tr').first().find('th');
    const dayNames = [];
    headerCells.each((index, cell) => {
      if (index > 0) dayNames.push(text($(cell).text()));
    });
    const courses = [];
    grid.find('tr').slice(1).each((_, row) => {
      const cells = $(row).find('td');
      if (cells.length < 8) return;
      const periodLabel = text($(cells[0]).text());
      const numbers = periodLabel.match(/\d+/g);
      if (!numbers) return;
      const startPeriod = Number(numbers[0]);
      const endPeriod = Number(numbers[1] ?? numbers[0]);
      cells.slice(1).each((column, cell) => {
        const day = dayNames[column] || null;
        $(cell).find('.kbcontent').each((_, block) => {
          const info = {};
          $(block).find('font[title]').each((__, font) => {
            info[$(font).attr('title')] = text($(font).text());
          });
          const courseName = info['课程名称'];
          if (!courseName) return;
          const weeks = info['周次'] || '';
          const parity = info['单双周'] || '';
          if (weekNumber !== null && !weekActive(`${weeks}(${parity || '周'})`, weekNumber)) return;
          courses.push({
            day,
            start_period: startPeriod,
            end_period: endPeriod,
            course_name: courseName,
            teacher: info['老师'] || '',
            class_name: info['教学班名称'] || '',
            students: info['选课人数'] || '',
            weeks,
            parity,
            classroom: info['上课地点教室'] || '',
            hours: info['上课总学时'] || '',
            nature: info['课程性质'] || '',
          });
        });
      });
    });
    courses.sort((left, right) => (DAY_ORDER[left.day] ?? 9) - (DAY_ORDER[right.day] ?? 9) ||
      left.start_period - right.start_period);
    return {
      term: resolvedTerm,
      class_id: classId,
      class_name: resolvedName,
      week: weekNumber,
      total: courses.length,
      courses,
    };
  }

  async defaultTerm() {
    if (this._defaultTerm) return this._defaultTerm;
    const { html } = await this.sendHtml('/jsxsd/xsxk/xkjg_list');
    const selected = text(load(html)('select[name=xnxq01id] option[selected]').attr('value'));
    if (!selected) throw new CommandError('UPSTREAM_RESPONSE', '无法确定当前学年学期。');
    this._defaultTerm = selected;
    return selected;
  }

  async getJson(pathWithQuery, params = {}) {
    const url = new URL(pathWithQuery, BASE_URL);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const headers = this.headers();
    headers.set('Accept', 'application/json, text/javascript, */*');
    const response = await this.request(url, { method: 'GET', headers });
    if (response.status >= 300 && response.status < 400) {
      await discardBody(response);
      throw new CommandError('UPSTREAM_REDIRECT_BLOCKED', '教务系统返回了意外跳转，已停止请求。');
    }
    const raw = await response.text();
    if (!response.ok) throw upstreamError(response.status);
    if (LOGIN_MARKERS.test(raw)) throw authExpired();
    try {
      return JSON.parse(raw);
    } catch {
      throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回预期的数据。');
    }
  }

  async postForm(pathWithQuery, form = {}) {
    const url = new URL(pathWithQuery, BASE_URL);
    const headers = this.headers();
    headers.set('Content-Type', 'application/x-www-form-urlencoded; charset=UTF-8');
    const body = form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString();
    const response = await this.request(url, { method: 'POST', headers, body });
    if (response.status >= 300 && response.status < 400) {
      await discardBody(response);
      throw new CommandError('UPSTREAM_REDIRECT_BLOCKED', '教务系统返回了意外跳转，请在官方教务系统核对结果。');
    }
    const raw = await response.text();
    if (!response.ok) throw upstreamError(response.status);
    if (LOGIN_MARKERS.test(raw)) throw authExpired();
    return raw;
  }

  async postDataTable(pathWithQuery, { start = 0, limit = 15 } = {}) {
    const url = new URL(pathWithQuery, BASE_URL);
    const headers = this.headers();
    headers.set('Content-Type', 'application/x-www-form-urlencoded; charset=UTF-8');
    headers.set('Accept', 'application/json, text/javascript, */*');
    const body = new URLSearchParams({
      sEcho: '1', iColumns: '11', iDisplayStart: String(start), iDisplayLength: String(limit), sSearch: '',
    }).toString();
    const response = await this.request(url, { method: 'POST', headers, body });
    const raw = await response.text();
    if (!response.ok) throw upstreamError(response.status);
    if (LOGIN_MARKERS.test(raw)) throw authExpired();
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回预期的列表数据。');
    }
    if (!payload || !Array.isArray(payload.aaData)) {
      throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回预期的列表数据。');
    }
    const total = Number.isSafeInteger(payload.iTotalRecords)
      ? payload.iTotalRecords
      : Number.isSafeInteger(payload.iTotalDisplayRecords) ? payload.iTotalDisplayRecords : payload.aaData.length;
    return { rows: payload.aaData, total };
  }

  gxhPath(endpoint, { kind, term, keyword = '', teacher = '' }) {
    const params = new URLSearchParams({ xnxq01id: term, xklx: String(kind) });
    if (keyword) params.set('kcxx', keyword);
    if (teacher) params.set('skls', teacher);
    if (endpoint === 'xsxklist') params.set('glct', '0');
    return `/jsxsd/gxhxsxk/${endpoint}?${params.toString()}`;
  }

  async gxhList({ kind = 4, term, keyword = '', teacher = '', start = 0, limit = 15 } = {}) {
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    const { rows, total } = await this.postDataTable(
      this.gxhPath('xsxklist', { kind, term: resolvedTerm, keyword, teacher }),
      { start, limit },
    );
    const courses = rows.map(row => {
      const status = row.sfqx == null ? '' : String(row.sfqx);
      const review = status === '1' ? '待审核' : Number(status) > 1 ? '学院审核中' : '';
      return {
        course_code: text(row.kch),
        course_name: text(row.kcmc),
        nature: text(row.kcxzmc),
        class_name: text(row.ktmc),
        teacher: text(row.skls),
        time: text(row.sksj),
        place: text(row.skdd),
        campus: text(row.xqmc),
        remaining: row.syl ?? null,
        capacity: row.xxrs ?? null,
        course_id: text(row.jx0404id),
        status,
        review_status: review,
        can_apply: status === '0',
        can_cancel: status === '1',
      };
    });
    return { term: resolvedTerm, kind, start, limit, total, courses };
  }

  async gxhApply(courseId, { kind = 4, term, reason = '' } = {}) {
    const id = String(courseId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw invalid('课程 ID 格式无效。');
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    const payload = await this.getJson('/jsxsd/gxhxsxk/gxhxk_xk', {
      jx0404id: id, xnxq01id: resolvedTerm, xklx: kind, sqly: reason,
    });
    if (!payload || payload.success !== true) {
      throw new CommandError('JWC_ACTION_REJECTED', payload?.message || payload?.msg || '个性化选课申请未被教务系统接受。', { exit: 4 });
    }
    return {
      applied: true, course_id: id, term: resolvedTerm, kind,
      message: typeof payload.message === 'string' ? payload.message : '选课申请已提交。',
    };
  }

  async gxhCancelApply(courseId, { term } = {}) {
    const id = String(courseId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw invalid('课程 ID 格式无效。');
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    const payload = await this.getJson('/jsxsd/gxhxsxk/gxhxk_xksq', { jx0404id: id, xnxq01id: resolvedTerm });
    if (!payload || payload.success !== true) {
      throw new CommandError('JWC_ACTION_REJECTED', payload?.message || '取消选课申请未被教务系统接受。', { exit: 4 });
    }
    return {
      cancelled: true, course_id: id, term: resolvedTerm,
      message: typeof payload.message === 'string' ? payload.message : '选课申请已取消。',
    };
  }

  async gxhDropList({ kind = 1, term, start = 0, limit = 15 } = {}) {
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    const { rows, total } = await this.postDataTable(
      this.gxhPath('xstklist', { kind, term: resolvedTerm }),
      { start, limit },
    );
    const courses = rows.map(row => ({
      course_code: text(row.kch),
      course_name: text(row.kcmc),
      class_name: text(row.ktmc),
      teacher: text(row.skls),
      time: text(row.sksj),
      place: text(row.skdd),
      campus: text(row.xqmc),
      remaining: row.syl ?? null,
      capacity: row.xxrs ?? null,
      course_id: text(row.jx0404id),
      drop_id: text(row.jx0501id),
      can_drop: Boolean(row.jx0501id),
    }));
    return { term: resolvedTerm, kind, start, limit, total, courses };
  }

  async gxhDrop(dropId, { kind = 1, term, reason = '' } = {}) {
    const id = String(dropId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw invalid('退课 ID 格式无效。');
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    const payload = await this.getJson('/jsxsd/gxhxsxk/gxhxk_tk', {
      jx0501id: id, xnxq01id: resolvedTerm, xklx: kind, sqly: reason,
    });
    if (!payload || payload.success !== true) {
      throw new CommandError('JWC_ACTION_REJECTED', payload?.message || payload?.msg || '退课申请未被教务系统接受。', { exit: 4 });
    }
    return {
      dropped: true, drop_id: id, term: resolvedTerm, kind,
      message: typeof payload.message === 'string' ? payload.message : '退课申请已提交。',
    };
  }

  async gxhCancelDrop(dropId, { term } = {}) {
    const id = String(dropId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw invalid('退课 ID 格式无效。');
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    const payload = await this.getJson('/jsxsd/gxhxsxk/gxhxk_tksq', { jx0501id: id, xnxq01id: resolvedTerm });
    if (!payload || payload.success !== true) {
      throw new CommandError('JWC_ACTION_REJECTED', payload?.message || '取消退课申请未被教务系统接受。', { exit: 4 });
    }
    return {
      cancelled: true, drop_id: id, term: resolvedTerm,
      message: typeof payload.message === 'string' ? payload.message : '退课申请已取消。',
    };
  }

  async gxhRecords({ kind = 1, term, start = 0, limit = 15 } = {}) {
    const resolvedTerm = term ? String(term).trim() : await this.defaultTerm();
    const { rows, total } = await this.postDataTable(
      this.gxhPath('xsxkcllist', { kind, term: resolvedTerm }),
      { start, limit },
    );
    const records = rows.map(row => {
      const selected = String(row.sfyx) === '1';
      const status = row.sfqx == null ? '' : String(row.sfqx);
      const review = text(row.shzt) || (Number(status) > 1 ? '学院审核中' : '');
      return {
        course_code: text(row.kch),
        course_name: text(row.kcmc),
        class_name: text(row.ktmc),
        teacher: text(row.skls),
        time: text(row.sksj),
        place: text(row.skdd),
        campus: text(row.xqmc),
        review_status: review,
        selected,
        course_id: text(row.jx0404id),
        can_cancel: status === '1' && !selected,
      };
    });
    return { term: resolvedTerm, kind, start, limit, total, records };
  }

  async deferRows() {
    const { html } = await this.sendHtml('/jsxsd/kscj/hksq_list');
    const $ = load(html);
    let table = null;
    $('table').each((_, candidate) => {
      if (table) return;
      const ths = $(candidate).find('th').map((__, th) => text($(th).text())).get();
      if (ths.includes('课程编号') && ths.includes('课程名称') && ths.includes('缓考原因')) table = $(candidate);
    });
    if (!table) throw new CommandError('UPSTREAM_RESPONSE', '教务系统未返回缓考课程列表。');
    const term = text($('body').text().match(/学年学期[:：]\s*([0-9-]+)/)?.[1] || '');
    return tableRecords($, table).map(record => {
      let applyMatch = null;
      let cancelMatch = null;
      record.cells.each((_, cell) => {
        const cellHtml = $(cell).html() || '';
        const apply = cellHtml.match(/hksjkz\(\s*['"]([^'"]*hksq_add\.jsp[^'"]*)['"]/);
        if (apply) applyMatch = apply[1];
        const cancel = cellHtml.match(/hksq_cancel\(\s*['"]([^'"]+)['"]\s*\)/);
        if (cancel) cancelMatch = cancel[1];
      });
      return {
        index: Number(record['序号']) || null,
        course_code: record['课程编号'] || '',
        course_name: record['课程名称'] || '',
        hours: record['学时'] || '',
        credits: record['学分'] || '',
        exam_type: record['考试方式'] || '',
        score_mark: record['成绩标识'] || '',
        reason: record['缓考原因'] || '',
        audit_status: record['审核状态'] || '',
        applied_at: record['申请时间'] || '',
        apply_available: Boolean(applyMatch),
        cancel_available: Boolean(cancelMatch),
        _term: term,
        _applyUrl: applyMatch,
        _cancelUrl: cancelMatch,
      };
    });
  }

  async deferList() {
    const rows = await this.deferRows();
    const term = rows.find(row => row._term)?._term || '';
    return {
      term,
      total: rows.length,
      courses: rows.map(({ _term, _applyUrl, _cancelUrl, ...row }) => row),
    };
  }

  async deferApply({ courseCode, reason, detail, phone, proof }) {
    const code = String(courseCode ?? '').trim();
    if (!code) throw invalid('course-code 不能为空。');
    const reasonValue = String(reason ?? '').trim();
    if (!reasonValue) throw invalid('缓考申请理由不能为空。');
    const detailText = String(detail ?? '').trim();
    if (!detailText) throw invalid('缓考原因说明不能为空。');
    if (detailText.length > 500) throw invalid('缓考原因说明不能超过 500 字。');
    const phoneText = String(phone ?? '').trim();
    if (!/^1[3-9]\d{9}$/.test(phoneText)) throw invalid('联系电话格式无效。');
    const proofPath = path.resolve(String(proof ?? ''));
    let stat;
    try {
      stat = await fs.stat(proofPath);
    } catch {
      throw invalid('无法读取缓考证明文件。');
    }
    if (!stat.isFile() || stat.size > 10 * 1024 * 1024) throw invalid('缓考证明须为不超过 10 MiB 的普通文件。');
    const extension = path.extname(proofPath).toLowerCase();
    if (!['.png', '.jpg', '.jpeg'].includes(extension)) throw invalid('缓考证明只支持 png、jpg、jpeg 图片。');
    const rows = await this.deferRows();
    const row = rows.find(item => item.course_code === code) ||
      rows.find(item => item.course_name === code) ||
      rows.find(item => String(item.index) === code);
    if (!row) throw new CommandError('NOT_FOUND', `未找到课程：${code}`, { exit: 3 });
    if (!row._applyUrl) throw new CommandError('JWC_ACTION_REJECTED', '该课程当前没有可用的缓考申请入口。', { exit: 4 });
    const { html: formHtml } = await this.sendHtml(row._applyUrl);
    const $form = load(formHtml);
    const form = $form('form[name=Form1]').first();
    const action = form.attr('action') || '';
    if (!/\/jsxsd\/kscj\/hksq_add_save/.test(action)) {
      throw new CommandError('UPSTREAM_RESPONSE', '缓考申请表单地址不符合预期。');
    }
    const allowedReasons = form.find('select[name=hkly] option').map((_, option) => text($form(option).attr('value'))).get().filter(Boolean);
    if (allowedReasons.length && !allowedReasons.includes(reasonValue)) {
      throw invalid(`缓考申请理由无效，可选：${allowedReasons.join('、')}。`);
    }
    const fields = {};
    form.find('input[type=hidden][name]').each((_, input) => {
      fields[$form(input).attr('name')] = $form(input).attr('value') || '';
    });
    const proofBuffer = await fs.readFile(proofPath);
    const formData = new FormData();
    for (const [key, value] of Object.entries(fields)) formData.set(key, value);
    formData.set('hkly', reasonValue);
    formData.set('hkyy', detailText);
    formData.set('lxfs', phoneText);
    formData.set('btnSubmit', '保存并送审');
    formData.set('fjzm', new Blob([proofBuffer], { type: extension === '.png' ? 'image/png' : 'image/jpeg' }), path.basename(proofPath));
    const response = await this.request(new URL(action, BASE_URL), { method: 'POST', headers: this.headers(), body: formData });
    if (response.status >= 300 && response.status < 400) {
      await discardBody(response);
      throw new CommandError('UPSTREAM_REDIRECT_BLOCKED', '缓考申请返回了意外跳转，请到官方教务系统核对结果。');
    }
    const html = await response.text();
    if (!response.ok) throw upstreamError(response.status);
    if (LOGIN_MARKERS.test(html)) throw authExpired();
    const message = rejectIfFailed(actionMessage(html), '缓考申请');
    return { submitted: true, course_code: row.course_code, course_name: row.course_name, reason: reasonValue, message };
  }

  async deferCancel(courseCode) {
    const code = String(courseCode ?? '').trim();
    if (!code) throw invalid('course-code 不能为空。');
    const rows = await this.deferRows();
    const row = rows.find(item => item.course_code === code) ||
      rows.find(item => item.course_name === code) ||
      rows.find(item => String(item.index) === code);
    if (!row) throw new CommandError('NOT_FOUND', `未找到课程：${code}`, { exit: 3 });
    if (!row._cancelUrl) throw new CommandError('JWC_ACTION_REJECTED', '该课程没有可撤销的缓考申请。', { exit: 4 });
    const url = new URL(row._cancelUrl, BASE_URL);
    if (url.origin !== BASE_URL) throw new CommandError('UPSTREAM_DESTINATION', '撤销地址不属于 CSU 教务系统。');
    const response = await this.request(url, { method: 'GET', headers: this.headers() });
    const html = await response.text();
    if (!response.ok) throw upstreamError(response.status);
    if (LOGIN_MARKERS.test(html)) throw authExpired();
    const message = rejectIfFailed(actionMessage(html), '撤销缓考申请');
    return { cancelled: true, course_code: row.course_code, course_name: row.course_name, message };
  }

  async retakeRows() {
    const { html } = await this.sendHtml('/jsxsd/kscj/cxbmxk_query');
    const $ = load(html);
    let table = null;
    $('table').each((_, candidate) => {
      if (table) return;
      const ths = $(candidate).find('th').map((__, th) => text($(th).text())).get();
      if (ths.includes('课程名称') && ths.includes('是否选课')) table = $(candidate);
    });
    if (!table) return [];
    return tableRecords($, table).map((record, position) => {
      const cellHtml = record.cells.last().html() || '';
      const apply = cellHtml.match(/bkbm_bm\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/);
      const drop = cellHtml.match(/bkbm_xk_cancel\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/);
      return {
        index: record['序号'] || String(position + 1),
        course_name: record['课程名称'] || '',
        hours: record['学时'] || '',
        credits: record['学分'] || '',
        replacement_code: record['替代课程编号'] || '',
        replacement_name: record['替代课程名称'] || '',
        replacement_hours: record['替代课程学时'] || '',
        replacement_credits: record['替代课程学分'] || '',
        status: record['是否选课'] || '',
        place: record['上课地点'] || '',
        time: record['上课时间'] || '',
        teacher: record['上课教师'] || '',
        apply_available: Boolean(apply),
        drop_available: Boolean(drop),
        _apply: apply ? { id: apply[1], term: apply[2], courseId: apply[3] } : null,
        _drop: drop ? { id: drop[1], paid: drop[2] } : null,
      };
    });
  }

  async retakeList() {
    const rows = await this.retakeRows();
    return {
      total: rows.length,
      courses: rows.map(({ _apply, _drop, ...row }) => row),
    };
  }

  async retakeApply(index) {
    const key = String(index ?? '').trim();
    if (!key) throw invalid('课程序号不能为空。');
    const rows = await this.retakeRows();
    const row = rows.find(item => String(item.index) === key) ||
      (/^\d+$/.test(key) ? rows[Number(key) - 1] : null);
    if (!row) throw new CommandError('NOT_FOUND', `未找到序号为 ${key} 的重修课程。`, { exit: 3 });
    if (!row._apply) throw new CommandError('JWC_ACTION_REJECTED', '该课程当前不可报名重修。', { exit: 4 });
    const params = new URLSearchParams({
      id: row._apply.id, xnxq01id: row._apply.term, cj0708id: row._apply.courseId, operate: 'bm',
    });
    const html = await this.postForm(`/jsxsd/kscj/cxbmxk_bm_save?${params.toString()}`, {});
    const message = rejectIfFailed(actionMessage(html), '重修报名');
    return { submitted: true, index: row.index, course_name: row.course_name, message };
  }

  async retakeDrop(index) {
    const key = String(index ?? '').trim();
    if (!key) throw invalid('课程序号不能为空。');
    const rows = await this.retakeRows();
    const row = rows.find(item => String(item.index) === key) ||
      (/^\d+$/.test(key) ? rows[Number(key) - 1] : null);
    if (!row) throw new CommandError('NOT_FOUND', `未找到序号为 ${key} 的重修课程。`, { exit: 3 });
    if (!row._drop) throw new CommandError('JWC_ACTION_REJECTED', '该课程当前没有可退的重修选课。', { exit: 4 });
    if (String(row._drop.paid) === '1') {
      throw new CommandError('JWC_ACTION_REJECTED', '该课程已缴费，不允许退课。', { exit: 4 });
    }
    const check = await this.getText(`/jsxsd/kscj/checkCt_ajax?type=4&cj0721id=${encodeURIComponent(row._drop.id)}`);
    if (String(check).trim() === '1') {
      throw new CommandError('JWC_ACTION_REJECTED', '当前不允许取消该重修选课。', { exit: 4 });
    }
    const params = new URLSearchParams({ id: row._drop.id, operate: 'qx' });
    const html = await this.postForm(`/jsxsd/kscj/cxbmxk_bm_save?${params.toString()}`, {});
    const message = rejectIfFailed(actionMessage(html), '退重修课程');
    return { dropped: true, index: row.index, course_name: row.course_name, message };
  }

  async getText(pathWithQuery) {
    const url = new URL(pathWithQuery, BASE_URL);
    const headers = this.headers();
    headers.set('Accept', 'text/plain, text/html, */*');
    const response = await this.request(url, { method: 'GET', headers });
    const raw = await response.text();
    if (!response.ok) throw upstreamError(response.status);
    if (LOGIN_MARKERS.test(raw)) throw authExpired();
    return raw;
  }

  async logoutRemote() {
    try {
      const response = await this.request(new URL('/jsxsd/xk/LoginToXk?method=exit', BASE_URL), {
        method: 'GET',
        headers: this.headers(),
        redirect: 'manual',
      });
      await discardBody(response);
    } catch {}
  }
}

module.exports = { JwcClient, weekActive };
