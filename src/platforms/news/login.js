'use strict';

const { loginWxxy } = require('../wxxy/login');
const { NewsClient } = require('./client');

async function loginNews(request, options = {}) {
  return loginWxxy(request, {
    ...options,
    command: 'csucli news login',
    verify: session => new NewsClient(request, session).classifies(),
  });
}

module.exports = { loginNews };
