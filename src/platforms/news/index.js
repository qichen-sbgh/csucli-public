'use strict';

const { CommandError } = require('../../core/errors');
const { createState } = require('../wxxy/session');
const { NewsClient } = require('./client');
const { loginNews } = require('./login');

function newsPlatform(directory, request) {
  const state = createState(directory);

  function client() {
    const session = state.session();
    if (!session) {
      throw new CommandError('AUTH_REQUIRED', '尚未登录学工号，请运行 csucli news login。', { exit: 4 });
    }
    return new NewsClient(request, session);
  }

  return {
    state,
    client,
    async login(options) {
      const { session } = await loginNews(request, options);
      state.saveSession(session);
      return { local_session: true };
    },
    async status(verify) {
      const session = state.session();
      if (!verify) return { local_session: Boolean(session) };
      if (!session) return { local_session: false, verified: false };
      await new NewsClient(request, session).classifies();
      return { local_session: true, verified: true };
    },
    async logout() {
      return { removed: state.deleteSession() };
    },
  };
}

module.exports = { newsPlatform };
