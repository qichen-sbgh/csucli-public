'use strict';

const { CommandError } = require('../../core/errors');
const { MailClient } = require('./client');
const { loginMail } = require('./login');
const { createState } = require('./session');

function mailPlatform(directory, request) {
  const state = createState(directory);

  function client() {
    const session = state.session();
    if (!session) {
      throw new CommandError('AUTH_REQUIRED', '尚未登录邮箱，请运行 csucli mail login。', { exit: 4 });
    }
    return new MailClient(request, session);
  }

  return {
    state,
    client,
    async login(options) {
      const { session, profile } = await loginMail(request, options);
      state.saveSession(session);
      return { local_session: true, email: profile.email };
    },
    async status(verify) {
      const session = state.session();
      if (!verify) return { local_session: Boolean(session) };
      if (!session) return { local_session: false, verified: false };
      const profile = await new MailClient(request, session).profile();
      return { local_session: true, verified: true, email: profile.email };
    },
    async logout(remote) {
      if (remote && state.session()) await client().logoutRemote();
      return { removed: state.deleteSession() };
    },
  };
}

module.exports = { mailPlatform };
