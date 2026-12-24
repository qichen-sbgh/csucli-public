'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createCredentialStore } = require('../src/auth/credentials');

test('keychain adapter round-trips credentials without putting them in process arguments', () => {
  let stored;
  const store = createCredentialStore({
    platform: 'darwin',
    invoke(args, input) {
      assert.doesNotMatch(args.join(' '), /fixture-user|fixture-password/);
      if (args[0] === '-q') {
        const encoded = /^add-generic-password -U -s csucli\.csu-unified-auth -a local-cas -X ([a-f\d]+)\n$/.exec(input);
        assert.ok(encoded);
        stored = Buffer.from(encoded[1], 'hex').toString();
        return { status: 0, stdout: '' };
      }
      if (args[0] === 'find-generic-password') {
        return stored ? { status: 0, stdout: `${stored}\n` } : { status: 44, stdout: '' };
      }
      assert.equal(args[0], 'delete-generic-password');
      if (!stored) return { status: 44 };
      stored = undefined;
      return { status: 0 };
    },
  });
  const credentials = { username: 'fixture-user', password: 'fixture-password　" \\ 字 ' };
  assert.equal(store.get(), null);
  store.save(credentials);
  assert.deepEqual(store.get(), credentials);
  assert.equal(store.clear(), true);
  assert.equal(store.clear(), false);
});

test('keychain adapter does not leak child process errors', () => {
  const store = createCredentialStore({
    platform: 'darwin',
    invoke: () => ({ status: 1, stderr: 'fixture-password' }),
  });
  assert.throws(() => store.get(), error =>
    error.code === 'KEYCHAIN_READ_FAILED' && !error.message.includes('fixture-password'));
});

test('unsupported systems do not store credentials as plaintext', () => {
  const store = createCredentialStore({
    platform: 'linux', invoke: () => assert.fail('Keychain called on an unsupported platform'),
  });
  assert.equal(store.get(), null);
  assert.throws(() => store.save({ username: 'name', password: 'password' }), { code: 'KEYCHAIN_UNAVAILABLE' });
});
