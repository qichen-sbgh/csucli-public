'use strict';

const { CommandError } = require('../../core/errors');
const { EcardClient } = require('./client');
const { loginEcard } = require('./login');
const { createState } = require('./session');

function ecardPlatform(directory, request) {
  const state = createState(directory);

  function client() {
    const session = state.session();
    if (!session) {
      throw new CommandError('AUTH_REQUIRED', '尚未登录校园卡平台，请运行 csucli ecard login。', { exit: 4 });
    }
    return new EcardClient(request, session);
  }

  return {
    state,
    client,
    async login(options) {
      const { session, profile } = await loginEcard(request, options);
      state.saveSession(session);
      return { local_session: true, name: profile.name, student_id: profile.student_id };
    },
    async status(verify) {
      const session = state.session();
      if (!verify) return { local_session: Boolean(session) };
      if (!session) return { local_session: false, verified: false };
      const profile = await new EcardClient(request, session).profile();
      return { local_session: true, verified: true, name: profile.name, student_id: profile.student_id };
    },
    async logout(remote) {
      if (remote && state.session()) await client().logoutRemote();
      return { removed: state.deleteSession() };
    },
  };
}

module.exports = { ecardPlatform };
