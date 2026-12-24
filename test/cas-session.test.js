'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { CookieJar } = require('tough-cookie');
const { CAS_LOGIN_URL, createCasSessionStore } = require('../src/auth/cas-session');
const { loginWithCsuCas } = require('../src/auth/csu-cas');

function mockKeychain() {
  const items = new Map();
  return {
    items,
    platform: 'darwin',
    invoke(args, input) {
      assert.doesNotMatch(args.join(' '), /fixture-cas/);
      if (args[0] === '-q') {
        const [, key, hex] = /^add-generic-password -U (-s csucli\.csu-cas-session -a [a-f\d]{64}) -X ([a-f\d]+)\n$/.exec(input);
        items.set(key, Buffer.from(hex, 'hex').toString());
        return { status: 0 };
      }
      const key = args.slice(1, 5).join(' ');
      if (!items.has(key)) return { status: 44 };
      if (args[0] === 'find-generic-password') return { status: 0, stdout: `${items.get(key)}\n` };
      assert.equal(args[0], 'delete-generic-password');
      items.delete(key);
      return { status: 0 };
    },
  };
}

test('secure identity cookies are isolated by data directory and expire at the issuer deadline', () => {
  const keychain = mockKeychain();
  let time = Date.now();
  const account = createCasSessionStore('/fixture/first', { ...keychain, now: () => time });
  const other = createCasSessionStore('/fixture/second', keychain);
  const jar = new CookieJar();
  const candidates = [
    'CASTGC=fixture-cas; Path=/authserver; Secure; HttpOnly; Max-Age=600',
    'notsecure=test; Path=/; HttpOnly',
    'nothttponly=test; Path=/; Secure',
    'parent=test; Domain=csu.edu.cn; Path=/; Secure; HttpOnly',
    'expired=test; Path=/; Secure; HttpOnly; Max-Age=0',
  ].map(line => jar.setCookieSync(line, CAS_LOGIN_URL));
  assert.equal(account.save(candidates), true);
  assert.deepEqual(account.get().map(cookie => cookie.key), ['CASTGC']);
  assert.equal(account.get()[0].value, 'fixture-cas');
  assert.equal(account.get()[0].expiryTime(), candidates[0].expiryTime());
  assert.deepEqual(other.get(), []);
  time = candidates[0].expiryTime() - 1;
  assert.deepEqual(account.get().map(cookie => cookie.key), ['CASTGC']);
  time += 1;
  assert.deepEqual(account.get(), []);
  assert.equal(account.clear(), true);
  assert.equal(account.clear(), false);
});

test('session cookies have no local deadline, including those in the old cache format', () => {
  const keychain = mockKeychain();
  let time = Date.now();
  const account = createCasSessionStore('/fixture/persisted', { ...keychain, now: () => time });
  const cookie = new CookieJar().setCookieSync('CASTGC=fixture-cas; Path=/authserver; Secure; HttpOnly', CAS_LOGIN_URL);
  assert.equal(account.save([cookie]), true);
  const [[key, encoded]] = keychain.items;
  const stored = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  assert.equal(stored.schema_version, 2);
  assert.equal(Object.hasOwn(stored, 'expires_at'), false);
  const oldDeadline = time + 8 * 60 * 60 * 1000;
  time += 7 * 24 * 60 * 60 * 1000;
  assert.equal(account.get()[0].value, 'fixture-cas');

  const legacy = { schema_version: 1, expires_at: oldDeadline, cookies: stored.cookies };
  keychain.items.set(key, Buffer.from(JSON.stringify(legacy)).toString('base64url'));
  assert.equal(account.get()[0].value, 'fixture-cas');
});

test('the same service can renew its own login without sending platform cookies to CAS', async () => {
  const keychain = mockKeychain();
  const firstProfile = 'https://first.csu.edu.cn/profile';
  const secondProfile = 'https://first.csu.edu.cn/api/profile';
  const redirect = url => new Response(null, { status: 302, headers: { Location: url } });
  const loginPage = '<form id="pwdFromId"><input id="pwdEncryptSalt" value="0123456789abcdef"><input name="password"><input type="checkbox" name="rememberMe" value="true"></form>';
  let passwordPosts = 0;
  const request = async (url, options) => {
    const cookie = options.headers.get('cookie');
    if (url.href === firstProfile || url.href === secondProfile) {
      assert.equal(cookie, null);
      const response = redirect(`${CAS_LOGIN_URL}?${new URLSearchParams({ service: url.href })}`);
      response.headers.append('Set-Cookie', 'fake=parent; Domain=csu.edu.cn; Path=/; Secure; HttpOnly');
      return response;
    }
    if (url.pathname === '/authserver/login') {
      const service = url.searchParams.get('service');
      if (options.method === 'POST') {
        assert.equal(service, firstProfile);
        assert.equal(cookie, null);
        assert.equal(options.body.get('username'), 'fixture-user');
        assert.equal(options.body.get('rememberMe'), 'true');
        passwordPosts += 1;
        const response = redirect(`${service}?ticket=first`);
        response.headers.append('Set-Cookie', 'CASTGC=fixture-cas; Path=/authserver; Secure; HttpOnly');
        return response;
      }
      if (service === secondProfile) {
        assert.equal(cookie, 'CASTGC=fixture-cas');
        return redirect(`${service}?ticket=second`);
      }
      assert.equal(cookie, null);
      return new Response(loginPage, { headers: { 'Content-Type': 'text/html' } });
    }
    if (url.pathname === '/authserver/checkNeedCaptcha.htl') return Response.json({ isNeed: false });
    const ticket = url.searchParams.get('ticket');
    assert.ok(['first', 'second'].includes(ticket), 'Unexpected service or ticket');
    assert.equal(`${url.origin}${url.pathname}`, ticket === 'first' ? firstProfile : secondProfile);
    assert.doesNotMatch(cookie || '', /fixture-cas/);
    return Response.json({ id: 1, user_no: 'fixture-user' }, {
      headers: { 'Set-Cookie': `session=${ticket}-only; Path=/; Secure; HttpOnly` },
    });
  };
  const first = await loginWithCsuCas(request, {
    profileUrl: firstProfile, casSession: createCasSessionStore('/fixture/shared', keychain),
    readCredentials: async () => ({ username: 'fixture-user', password: 'fixture-password' }),
  });
  const second = await loginWithCsuCas(request, {
    profileUrl: secondProfile, casSession: createCasSessionStore('/fixture/shared', keychain), reuseCas: true,
    readCredentials: async () => assert.fail('Reusing CAS must not read the password'),
  });
  assert.equal(passwordPosts, 1);
  assert.equal(first.cas_session_cached, true);
  assert.equal(first.reused_cas_session, false);
  assert.equal(second.reused_cas_session, true);
  assert.deepEqual(first.session.cookies.map(cookie => cookie.value), ['first-only']);
  assert.deepEqual(second.session.cookies.map(cookie => cookie.value), ['second-only']);
});
