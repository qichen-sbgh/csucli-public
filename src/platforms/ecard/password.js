'use strict';

const { createHash } = require('node:crypto');
const { CommandError, invalid } = require('../../core/errors');

const DIGIT_IMAGES = {
  'cbe6d35b4680915b040ab31b9bd47d18': 9,
  'baa1c973210c6ddf73f475567f413d29': 5,
  '17bab0dee8b8bda4fe05190c8ab2cdfe': 1,
  '674126a625e8ea4969d44b7bd494c3ab': 2,
  '1de9de01cdaeb4636b0e8b56d3e74f88': 4,
  'bcfcf6a9606e6930cc2b0b74cc57e53a': 7,
  '487b062c6dae3c6f2f0738e865a715a4': 8,
  '178d201cfcd9b2c3dcb8935ffdbcfd00': 3,
  '3db631d021b09948714cbfc0d5e88d6d': 6,
  '6ac2c1d871bd55c1eccd336cec447954': 0,
};

function unreadable() {
  return new CommandError('ECARD_KEYBOARD_UNREADABLE', '校园卡安全键盘图片与已知版本不一致，无法编码查询密码，未提交密码。');
}

function decodeKeyboard(data) {
  const source = data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  const characters = source?.numberKeyboard;
  const images = source?.numberKeyboardImage;
  const uuid = source?.uuid;
  if (!source || typeof uuid !== 'string' || !uuid || typeof characters !== 'string' ||
      characters.length < 10 || !Array.isArray(images) || images.length !== characters.length || !images.length) {
    throw unreadable();
  }
  const digits = images.map(image => {
    if (typeof image !== 'string') throw unreadable();
    const digest = createHash('md5').update(Buffer.from(image, 'base64')).digest('hex');
    const digit = DIGIT_IMAGES[digest];
    if (digit === undefined) throw unreadable();
    return digit;
  });
  if (new Set(digits).size !== digits.length) throw unreadable();
  return { uuid, characters, digits };
}

function mapPassword(password, keyboard) {
  const text = String(password);
  if (!/^\d{6}$/.test(text)) throw invalid('校园卡查询密码应为 6 位数字。');
  let mapped = '';
  for (const character of text) {
    const index = keyboard.digits.indexOf(Number(character));
    if (index < 0) throw unreadable();
    mapped += keyboard.characters[index];
  }
  return mapped;
}

function encodePassword(password, keyboard) {
  return `1$1$${mapPassword(password, keyboard)}$1$${keyboard.uuid}`;
}

module.exports = { decodeKeyboard, encodePassword, mapPassword };
