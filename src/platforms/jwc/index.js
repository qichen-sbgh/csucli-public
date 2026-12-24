'use strict';

const { CommandError } = require('../../core/errors');
const { JwcClient } = require('./client');
const { loginJwc } = require('./login');
const { createState } = require('./session');

function jwcPlatform(directory, request) {
  const state = createState(directory);

  function client() {
    const session = state.session();
    if (!session) {
      throw new CommandError('AUTH_REQUIRED', '尚未登录教务系统，请运行 csucli jwc login。', { exit: 4 });
    }
    return new JwcClient(request, session);
  }

  return {
    state,
    client,
    async login(options) {
      const { session, profile } = await loginJwc(request, options);
      state.saveSession(session);
      return { local_session: true, name: profile.name, student_id: profile.student_id };
    },
    async status(verify) {
      const session = state.session();
      if (!verify) return { local_session: Boolean(session) };
      if (!session) return { local_session: false, verified: false };
      const profile = await new JwcClient(request, session).profile();
      return { local_session: true, verified: true, name: profile.name, student_id: profile.student_id };
    },
    async logout(remote) {
      if (remote && state.session()) await client().logoutRemote();
      return { removed: state.deleteSession() };
    },
  };
}

module.exports = { jwcPlatform };
