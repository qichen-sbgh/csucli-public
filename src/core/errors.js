'use strict';

class CommandError extends Error {
  constructor(code, message, { exit = 1, status, actionUrl, details } = {}) {
    super(message);
    this.code = code;
    this.exit = exit;
    this.status = status;
    this.actionUrl = actionUrl;
    this.details = details;
  }
}

function invalid(message) {
  return new CommandError('INVALID_INPUT', message, { exit: 2 });
}

function positiveId(value, label) {
  const text = String(value);
  const number = Number(text);
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(number)) {
    throw invalid(`${label}必须是有效的正整数。`);
  }
  return number;
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

module.exports = { CommandError, invalid, object, positiveId };
