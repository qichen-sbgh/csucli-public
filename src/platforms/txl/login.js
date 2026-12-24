'use strict';

const { loginWxxy } = require('../wxxy/login');
const { TxlClient } = require('./client');

async function loginTxl(request, options = {}) {
  return loginWxxy(request, {
    ...options,
    command: 'csucli txl login',
    verify: session => new TxlClient(request, session).categories(),
  });
}

module.exports = { loginTxl };
