'use strict';

const { createCipheriv, randomInt } = require('node:crypto');
const { CommandError } = require('../core/errors');
const { IDENTITY, PASSWORD_PATH } = require('./cas-session');

const RANDOM_CHARS = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678';

function invalidForm(message = '学校登录表单格式已改变，未提交密码。') {
  return new CommandError('AUTH_FAILED', message, { exit: 4 });
}

function randomString(length) {
  return Array.from({ length }, () => RANDOM_CHARS[randomInt(RANDOM_CHARS.length)]).join('');
}

function encryptPassword(password, salt) {
  const key = Buffer.from(salt.trim(), 'utf8');
  if (![16, 24, 32].includes(key.length)) throw invalidForm();
  const iv = Buffer.from(randomString(16), 'utf8');
  const cipher = createCipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  return Buffer.concat([cipher.update(`${randomString(64)}${password}`, 'utf8'), cipher.final()]).toString('base64');
}

function submitTarget(target, current) {
  let action;
  try {
    action = new URL(target || current, current);
  } catch {
    throw invalidForm();
  }
  if (action.origin !== IDENTITY || action.pathname !== PASSWORD_PATH || action.username || action.password) {
    throw invalidForm('登录表单指向了非预期的认证地址。');
  }
  const services = current.searchParams.getAll('service');
  const targetServices = action.searchParams.getAll('service');
  if (services.length > 1 || targetServices.length > 1 ||
      (targetServices.length && targetServices[0] !== services[0])) {
    throw invalidForm('学校登录表单改变了原始服务回调，未提交密码。');
  }
  if (!action.search) action.search = current.search;
  else if (services.length && !targetServices.length) action.searchParams.set('service', services[0]);
  action.hash = '';
  return action;
}

function loginForm(document, current, rememberCas) {
  const form = document('form#pwdFromId').first();
  const salt = form.find('input#pwdEncryptSalt').attr('value');
  if (!salt || !form.find('input[name=password]:enabled').length) throw invalidForm();
  const action = submitTarget(form.attr('action'), current);
  const fields = new URLSearchParams();
  form.find('input[name]:enabled').each((_, input) => {
    const element = document(input);
    const name = element.attr('name');
    if (name === 'passwordText' || ['checkbox', 'submit', 'button', 'reset', 'file', 'image'].includes(element.attr('type')?.toLowerCase())) {
      return;
    }
    fields.set(name, element.attr('value') || '');
  });
  const remember = form.find('input[type="checkbox"][name="rememberMe"]:enabled').first();
  if (rememberCas && remember.attr('value') === 'true' &&
      !remember.closest('fieldset[disabled], [hidden], [aria-hidden="true"], [aria-disabled="true"]').length) {
    fields.set('rememberMe', 'true');
  }
  return { action, fields, salt };
}

module.exports = { encryptPassword, loginForm };
