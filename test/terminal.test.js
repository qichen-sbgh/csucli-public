'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const test = require('node:test');
const { terminal } = require('../src/cli/terminal');

function mockTerminal(context, options) {
  const oldTerm = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  context.after(() => {
    if (oldTerm === undefined) delete process.env.TERM;
    else process.env.TERM = oldTerm;
  });

  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = enabled => { input.isRaw = enabled; };
  let written = '';
  const output = new Writable({
    write(chunk, _encoding, callback) {
      written += chunk.toString();
      callback();
    },
  });
  output.isTTY = true;
  output.columns = 80;
  context.after(() => { input.destroy(); output.destroy(); });
  return { input, io: terminal(input, output, options), written: () => written };
}

const fixturePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZioAAAAASUVORK5CYII=', 'base64');

async function savedCaptchaPath(written) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const match = /验证码图片已保存：([^\n]+)\n/.exec(written());
    if (match && written().includes('验证码（本人输入）：')) return match[1];
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('CAPTCHA path was not saved or displayed');
}

async function testDirectory(context) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'csucli-captcha-test-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('ordinary prompts are still visible after readline clears the line', async context => {
  const { input, io, written } = mockTerminal(context);
  const answer = io.ask('学号/工号：');
  assert.match(written().split('\x1b[0J').at(-1), /学号\/工号：/);
  input.write('fixture-user\r');
  assert.equal(await answer, 'fixture-user');
  assert.equal(input.isRaw, false);
});

test('password prompts remain visible without echoing input', async context => {
  const { input, io, written } = mockTerminal(context);
  const answer = io.ask('统一身份认证密码：', true);
  assert.equal(written(), '统一身份认证密码：');
  input.write('fixture-password\r');
  assert.equal(await answer, 'fixture-password');
  assert.equal(written(), '统一身份认证密码：\n');
  assert.equal(input.isRaw, false);
});

test('Ctrl+C cancels the prompt and restores terminal mode', async context => {
  const { input, io } = mockTerminal(context);
  const answer = io.ask('验证码：');
  input.write('\x03');
  await assert.rejects(answer, { code: 'CANCELLED', exit: 130 });
  assert.equal(input.isRaw, false);
});

test('CAPTCHA images are saved under the data directory and retained after manual input', async context => {
  const directory = await testDirectory(context);
  const { input, io, written } = mockTerminal(context, { directory });
  const answer = io.captcha(fixturePng);
  const file = await savedCaptchaPath(written);
  assert.equal(path.dirname(file), path.join(directory, 'captcha'));
  assert.equal(path.extname(file), '.png');
  assert.deepEqual(await fs.readFile(file), fixturePng);
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.match(written(), /验证码（本人输入）：/);
  input.write('manual-code\r');
  assert.equal(await answer, 'manual-code');
  assert.doesNotMatch(written(), /manual-code/);
  assert.deepEqual(await fs.readFile(file), fixturePng);
});

test('cancelling manual entry keeps the saved CAPTCHA and restores terminal mode', async context => {
  const directory = await testDirectory(context);
  const { input, io, written } = mockTerminal(context, { directory });
  const answer = io.captcha(fixturePng);
  const file = await savedCaptchaPath(written);
  input.write('\x03');
  await assert.rejects(answer, { code: 'CANCELLED' });
  assert.deepEqual(await fs.readFile(file), fixturePng);
  assert.equal(input.isRaw, false);
});

test('an invalid CAPTCHA image is not saved', async context => {
  const directory = await testDirectory(context);
  const { io, written } = mockTerminal(context, { directory });
  await assert.rejects(io.captcha(Buffer.from('<html>not an image</html>')), { code: 'AUTH_FAILED' });
  assert.equal(written(), '');
  await assert.rejects(fs.stat(path.join(directory, 'captcha')), { code: 'ENOENT' });
});
