'use strict';

const { openAsBlob } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { lookup } = require('mime-types');
const { CommandError, invalid, object, positiveId } = require('../../core/errors');
const { discardBody, requireObject } = require('../../core/http');
const { homeworkActivity } = require('./catalogue');
const { LMS } = require('./state');

async function filePlan(filename) {
  let stat;
  try {
    stat = await fs.stat(filename);
  } catch {
    throw invalid(`无法读取附件：${path.basename(filename)}`);
  }
  if (!stat.isFile() || !stat.size) throw invalid('附件必须是非空普通文件。');
  return { path: filename, name: path.basename(filename), size: stat.size };
}

function qiniuHost(host) {
  return host === 'up.qbox.me' || host.endsWith('.qiniup.com') || host.endsWith('.qiniu.com');
}

function uploadUrl(raw) {
  if (typeof raw !== 'string' || !raw) throw new CommandError('UPLOAD_FAILED', '畅课未提供上传地址。');
  let url;
  try {
    url = new URL(raw, LMS);
  } catch {
    throw new CommandError('UPLOAD_FAILED', '畅课返回了无效上传地址。');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new CommandError('UPLOAD_FAILED', '畅课未提供可信的 HTTPS 上传地址。');
  }
  return url;
}

async function newCallback(client) {
  const response = await client.send('/d/version', { allow: [404] });
  if (response.status !== 200) {
    await discardBody(response);
    return false;
  }
  const version = /\b(\d+)\.(\d+)(?:\.\d+)?/.exec(await response.text());
  return Boolean(version && (+version[1] > 1 || (+version[1] === 1 && +version[2] >= 82)));
}

async function upload(client, file) {
  const type = lookup(file.name) || 'application/octet-stream';
  let contents;
  try {
    contents = await openAsBlob(file.path, { type });
  } catch {
    throw new CommandError('UPLOAD_FAILED', '无法读取已确认的附件。');
  }
  if (contents.size !== file.size) throw new CommandError('UPLOAD_FAILED', '附件大小已变化，请重新预览。');
  const { data } = await client.write('/api/uploads', {
    data: true,
    payload: { name: file.name, size: file.size, parent_type: null, parent_id: 0 },
  });
  const record = requireObject(data);
  const id = positiveId(record.id, '上传 ID');
  if (record.is_cc_video) throw new CommandError('UPLOAD_UNSUPPORTED', '暂不支持云视频上传。');
  const url = uploadUrl(record.upload_url ?? record.url);
  const headers = url.origin === LMS ? client.sessionHeaders(url) : new Headers();
  const binary = record.storage_type === 'S3' && record.transcoder === 'WRPC';
  let body;
  if (binary) {
    headers.set('Content-Type', type);
    body = contents;
  } else {
    body = new FormData();
    if (qiniuHost(url.hostname)) {
      if (typeof record.key !== 'string' || !record.key) throw new CommandError('UPLOAD_FAILED', '上传记录缺少文件键。');
      const authorization = await client.get('/api/uptoken', { params: { key: record.key } });
      if (typeof authorization.uptoken !== 'string' || !authorization.uptoken) {
        throw new CommandError('UPLOAD_FAILED', '获取上传凭证失败。');
      }
      body.append('key', record.key);
      body.append('token', authorization.uptoken);
    }
    body.append('file', contents, file.name);
  }
  const response = await client.request(url, { method: binary ? 'PUT' : 'POST', headers, body, timeout: 120000 });
  await discardBody(response);
  if (!response.ok) throw new CommandError('UPLOAD_FAILED', `上传附件失败（HTTP ${response.status}）。`);
  if (binary) {
    if (await newCallback(client)) {
      await client.write(`/api/uploads/${id}/callback`);
    } else {
      await client.write(`/internal-api/upload/callback/${id}`, { payload: { file_key: id } });
    }
  }
  return { id, name: file.name, size: file.size };
}

async function submitHomework(client, activityId, options, review) {
  const comment = (options.comment || '').trim();
  const files = await Promise.all((options.file || []).map(filePlan));
  if (!comment && !files.length) throw invalid('至少提供 --comment 或 --file。');
  const activity = await homeworkActivity(client, activityId);
  if (activity.published === false) throw invalid('作业未发布，不能提交。');
  const plan = {
    dry_run: Boolean(options.dryRun),
    activity_id: activityId,
    title: activity.title ?? '',
    course_id: activity.course_id ?? null,
    comment,
    files,
    is_closed: Boolean(activity.is_closed),
    submit_by_group: Boolean(activity.submit_by_group),
  };
  if (plan.dry_run) return plan;
  await review(plan);
  const uploaded = [];
  try {
    for (const file of files) uploaded.push(await upload(client, file));
    const { status } = await client.write(`/api/course/activities/${activityId}/submissions`, {
      expected: [201],
      payload: { comment, is_draft: false, slides: [], uploads: uploaded.map(file => file.id) },
    });
    return { activity_id: activityId, status_code: status, uploaded_files: uploaded };
  } catch (error) {
    if (error instanceof CommandError) {
      error.message += ' 未重试；请在官方平台确认提交状态后再操作。';
    }
    throw error;
  }
}

async function retractHomework(client, activityId, options, review) {
  const activity = await homeworkActivity(client, activityId);
  if (activity.published === false) throw invalid('作业未发布，不能撤回。');
  const user = await client.userId();
  const submission = await client.get(`/api/course/activities/${activityId}/students/${user}/submission`, { allow: [404] });
  if (!submission?.id) {
    throw new CommandError('NO_SUBMISSION', `作业 ${activityId} 没有可撤回的提交记录。`, { exit: 3 });
  }
  if (submission.is_draft) {
    throw new CommandError('ALREADY_DRAFT', '该作业当前已是草稿，无需撤回。', { exit: 2 });
  }
  if (activity.data?.allow_retract === false || submission.can_retract === false) {
    throw new CommandError('RETRACT_NOT_ALLOWED', '该作业当前不允许撤回（老师未开启学生撤回，或已评分/超过撤回条件）。', { exit: 2 });
  }
  const plan = {
    dry_run: Boolean(options.dryRun),
    activity_id: activityId,
    submission_id: submission.id,
    title: activity.title ?? '',
    course_id: activity.course_id ?? null,
    is_closed: Boolean(activity.is_closed),
    uploads: Array.isArray(submission.uploads) ? submission.uploads.filter(item => item && typeof item === 'object')
      .map(item => ({ id: item.id ?? null, name: item.name ?? item.title ?? null })) : [],
  };
  if (plan.dry_run) return plan;
  await review(plan);
  try {
    const { status } = await client.write(`/api/submissions/${submission.id}/retract`, {
      method: 'PUT',
      payload: {},
    });
    return { activity_id: activityId, submission_id: submission.id, status: 'retracted', status_code: status };
  } catch (error) {
    if (error instanceof CommandError) {
      error.message += ' 未重试；请在官方平台确认提交状态后再操作。';
    }
    throw error;
  }
}

async function checkin(client, state, rawId, options, review) {
  const choices = [
    ['number', options.code !== undefined],
    ['qr', options.qrJson !== undefined],
    ['qr', options.qrFile !== undefined],
    ['self_registration', options.self === true],
  ].filter(([, on]) => on);
  if (choices.length !== 1) throw invalid('只可选择一种签到方式：--code、--qr-json、--qr-file 或 --self。');
  const [[mode]] = choices;
  let id = rawId;
  let qrData;
  if (mode === 'number' && !/^\d{4}$/.test(options.code)) throw invalid('数字码必须为 4 位数字。');
  if (mode === 'qr') {
    let contents = options.qrJson;
    if (options.qrFile !== undefined) {
      try {
        const file = await fs.stat(options.qrFile);
        if (!file.isFile() || file.size > 65536) throw new Error('invalid QR file');
        contents = await fs.readFile(options.qrFile, 'utf8');
      } catch {
        throw invalid('无法读取二维码文本文件（须为普通 UTF-8 文件，不超过 64 KiB）。');
      }
    }
    let decoded;
    try {
      decoded = object(JSON.parse(contents.replace(/^\uFEFF/, '')));
    } catch {
      throw invalid('需要官方二维码解码后的 JSON 文本，不能传二维码图片。');
    }
    if (!decoded || typeof decoded.data !== 'string' || !decoded.data) throw invalid('二维码缺少有效的 data。');
    const fromQr = positiveId(decoded.rollcallId, '二维码里的点名 ID');
    if (id !== undefined && id !== fromQr) throw invalid('点名 ID 与二维码不一致。');
    id = fromQr;
    qrData = decoded.data;
  }
  if (id === undefined) throw invalid('请提供点名 ID。');
  await review({ rollcall_id: id, mode });
  const payload = { deviceId: state.deviceId() };
  if (mode === 'number') payload.numberCode = options.code;
  if (mode === 'qr') payload.data = qrData;
  const result = await client.write(`/api/rollcall/${id}/answer_${mode}_rollcall`, {
    method: 'PUT', payload, expected: [200], data: mode === 'qr',
  });
  if (mode === 'qr' && result.data?.status !== 'on_call') {
    throw new CommandError('CHECKIN_REJECTED', '服务端没有确认签到成功，请在官方客户端核对。');
  }
  return { rollcall_id: id, mode, status_code: result.status };
}

module.exports = { checkin, retractHomework, submitHomework };
