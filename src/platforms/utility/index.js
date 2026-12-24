'use strict';

const { CommandError } = require('../../core/errors');
const { UtilityClient } = require('./client');
const { loginUtility } = require('./login');
const { createState } = require('./session');

function utilityPlatform(directory, request) {
  const state = createState(directory);

  function client() {
    const session = state.session();
    if (!session) {
      throw new CommandError('AUTH_REQUIRED', '尚未登录水电平台，请运行 csucli utility login。', { exit: 4 });
    }
    return new UtilityClient(request, session);
  }

  return {
    state,
    client,
    async login(options) {
      const { session } = await loginUtility(request, options);
      state.saveSession(session);
      return { local_session: true };
    },
    async status(verify) {
      const session = state.session();
      if (!verify) return { local_session: Boolean(session) };
      if (!session) return { local_session: false, verified: false };
      await new UtilityClient(request, session).getInfo();
      return { local_session: true, verified: true };
    },
    async logout() {
      return { removed: state.deleteSession() };
    },
  };
}

module.exports = { utilityPlatform };
