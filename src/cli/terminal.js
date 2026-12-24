'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline/promises');
const { Writable } = require('node:stream');
const { CommandError } = require('../core/errors');

const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');

function imageExtension(image) {
  if (image.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) return 'png';
  if (image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) return 'jpg';
  if (/^GIF8[79]a$/.test(image.toString('latin1', 0, 6))) return 'gif';
  if (image.toString('latin1', 0, 4) === 'RIFF' && image.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  throw new CommandError('AUTH_FAILED', '学校未返回受支持的验证码图片，未提交密码。', { exit: 4 });
}

function terminal(input, output, { directory = path.join(os.tmpdir(), 'csucli-captcha') } = {}) {
  return {
    interactive: Boolean(input.isTTY && output.isTTY),
    async ask(message, secret = false) {
      const promptOutput = secret ? new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      }) : output;
      const abort = new AbortController();
      const readline = createInterface({ input, output: promptOutput, terminal: true, historySize: 0 });
      readline.on('SIGINT', () => abort.abort());
      readline.on('close', () => abort.abort());
      if (secret) output.write(message);
      try {
        return await readline.question(secret ? '' : message, { signal: abort.signal });
      } catch {
        throw new CommandError('CANCELLED', '输入已中断。', { exit: 130 });
      } finally {
        readline.close();
        if (secret) output.write('\n');
      }
    },
    async captcha(image) {
      const extension = imageExtension(image);
      const captchaDirectory = path.join(directory, 'captcha');
      const file = path.join(
        captchaDirectory,
        `captcha-${Date.now()}-${randomBytes(4).toString('hex')}.${extension}`,
      );
      try {
        await fs.mkdir(captchaDirectory, { recursive: true, mode: 0o700 });
        await fs.writeFile(file, image, { mode: 0o600, flag: 'wx' });
      } catch {
        throw new CommandError('CAPTCHA_SAVE_FAILED', '无法保存验证码图片，未提交密码。', { exit: 4 });
      }
      output.write(`验证码图片已保存：${file}\n`);
      return await this.ask('验证码（本人输入）：', true);
    },
    note(message) { output.write(`${message}\n`); },
  };
}

function requireInteractive(io, json) {
  if (!io.interactive || json) {
    throw new CommandError('INTERACTIVE_REQUIRED', '作答请使用交互终端，不能使用 --json。', { exit: 2 });
  }
}

async function confirm(io, options, message) {
  if (options.yes) return;
  if (options.json || !io.interactive) {
    throw new CommandError('CONFIRMATION_REQUIRED', '非交互执行写操作需要显式 --yes。', { exit: 2 });
  }
  const answer = await io.ask(`${message} [y/N] `);
  if (!/^y(?:es)?$/i.test(answer.trim())) throw new CommandError('CANCELLED', '操作已取消。');
}

module.exports = { confirm, requireInteractive, terminal };
