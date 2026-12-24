'use strict';

const { CommandError } = require('../../core/errors');
const { loginLibrary } = require('./login');
const { LibzwClient } = require('./libzw');
const { OpacClient } = require('./opac');
const { createState } = require('./session');

function authRequired() {
  return new CommandError('AUTH_REQUIRED', '尚未登录图书馆平台，请运行 csucli library login。', { exit: 4 });
}

function libraryPlatform(directory, request) {
  const state = createState(directory);

  function session() {
    const current = state.session();
    if (!current) throw authRequired();
    return current;
  }

  return {
    state,
    libzw() { return new LibzwClient(request, session().libzw.token); },
    opac() { return new OpacClient(request, session().opac); },
    async login(options) {
      const { session: created, profile } = await loginLibrary(request, options);
      state.saveSession(created);
      return { local_session: true, name: profile.name, student_id: profile.student_id };
    },
    async status(verify) {
      const current = state.session();
      if (!verify) return { local_session: Boolean(current) };
      if (!current) return { local_session: false, verified: false };
      const profile = await new LibzwClient(request, current.libzw.token).my();
      await new OpacClient(request, current.opac).userInfo();
      return { local_session: true, verified: true, name: profile.name, student_id: profile.student_id };
    },
    async logout() {
      return { removed: state.deleteSession() };
    },
  };
}

module.exports = { libraryPlatform };
