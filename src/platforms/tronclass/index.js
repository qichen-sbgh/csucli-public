'use strict';

const { loginWithCsuCas } = require('../../auth/csu-cas');
const { CommandError } = require('../../core/errors');
const { TronClassClient } = require('./client');
const { createState } = require('./state');

function tronclassPlatform(directory, request) {
  const state = createState(directory);

  function client() {
    const session = state.session();
    if (!session) {
      throw new CommandError('AUTH_REQUIRED', '尚未登录畅课，请运行 csucli tronclass login。', { exit: 4 });
    }
    return new TronClassClient(request, session);
  }

  return {
    state,
    client,
    async login(options) {
      const profileUrl = new URL('/api/profile', state.configuredUrl());
      const { session, ...result } = await loginWithCsuCas(request, { ...options, profileUrl });
      state.saveSession(session);
      return { local_session: true, ...result };
    },
    async status(verify) {
      const session = state.session();
      if (!verify) return { local_session: Boolean(session) };
      if (!session) return { local_session: false, verified: false };
      await new TronClassClient(request, session).userId();
      return { local_session: true, verified: true };
    },
    async logout(remote) {
      if (remote && state.session()) {
        await client().write('/api/logout');
      }
      return { removed: state.deleteSession() };
    },
  };
}

module.exports = { tronclassPlatform };
