'use strict';

const assert = require('node:assert/strict');
const { createDecipheriv } = require('node:crypto');
const { test } = require('node:test');
const { load } = require('cheerio');
const { encryptPassword, loginForm } = require('../src/auth/cas-form');

const service = 'http://service.example.test/callback';
const current = new URL(`https://ca.csu.edu.cn/authserver/login?${new URLSearchParams({ service })}`);
const salt = '0123456789abcdef';

function form(action) {
  return load(`
    <form id="pwdFromId" action="${action}">
      <input id="pwdEncryptSalt" value="${salt}">
      <input type="hidden" name="password">
      <input type="password" name="passwordText" value="do-not-send">
      <input type="hidden" name="execution" value="fixture">
      <input type="hidden" name="disabled" disabled value="do-not-send">
      <input type="checkbox" name="rememberMe" value="true">
    </form>
  `);
}

test('CAS form retains the exact service and submits only enabled form fields', () => {
  const defaultAction = loginForm(form('/authserver/login'), current, false);
  assert.equal(defaultAction.action.href, current.href);
  assert.deepEqual([...defaultAction.fields], [['password', ''], ['execution', 'fixture']]);
  const explicitAction = loginForm(form('/authserver/login?form=fixture'), current, true);
  assert.equal(explicitAction.action.searchParams.get('service'), service);
  assert.equal(explicitAction.action.searchParams.get('form'), 'fixture');
  assert.equal(explicitAction.fields.get('rememberMe'), 'true');
});

test('CAS form cannot change or add a second service or redirect credentials', () => {
  for (const action of [
    '/authserver/login?service=changed',
    `${current.href}&amp;service=changed`,
    `http://${current.host}${current.pathname}`,
    'https://other.example/authserver/login',
  ]) {
    assert.throws(() => loginForm(form(action), current, false), { code: 'AUTH_FAILED' });
  }
});

test('CAS password uses AES-CBC with a 64-character prefix and preserves UTF-8 password bytes', () => {
  const password = ' 测试-password ';
  const data = Buffer.from(encryptPassword(password, salt), 'base64');
  const decipher = createDecipheriv('aes-128-cbc', Buffer.from(salt), Buffer.alloc(16));
  const clear = Buffer.concat([decipher.update(data), decipher.final()]);
  assert.match(clear.subarray(16, 64).toString(), /^[ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678]{48}$/);
  assert.equal(clear.subarray(64).toString(), password);
});
