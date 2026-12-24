'use strict';

const { CommandError } = require('../../core/errors');
const { TxlClient } = require('./client');
const { loginTxl } = require('./login');
const { createState } = require('../wxxy/session');

function txlPlatform(directory, request) {
  const state = createState(directory);

  function client() {
    const session = state.session();
    if (!session) {
      throw new CommandError('AUTH_REQUIRED', '尚未登录通讯录，请运行 csucli txl login。', { exit: 4 });
    }
    return new TxlClient(request, session);
  }

  return {
    state,
    client,
    async login(options) {
      const { session } = await loginTxl(request, options);
      state.saveSession(session);
      return { local_session: true };
    },
    async status(verify) {
      const session = state.session();
      if (!verify) return { local_session: Boolean(session) };
      if (!session) return { local_session: false, verified: false };
      await new TxlClient(request, session).categories();
      return { local_session: true, verified: true };
    },
    async logout() {
      return { removed: state.deleteSession() };
    },
  };
}

module.exports = { txlPlatform };
