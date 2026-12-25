'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { version } = require('../package.json');
const { run } = require('../src/cli');
const { createSkillManager } = require('../src/core/skill');

function harness(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'csucli-self-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { CODEX_HOME: path.join(directory, 'codex'), CSUCLI_DATA_DIR: path.join(directory, 'data') };
  const target = path.join(env.CODEX_HOME, 'skills', 'csucli');
  async function invoke(...args) {
    let stdout = '';
    let stderr = '';
    const exit = await run(['--json', 'self', ...args], {
      env,
      fetchImpl: () => assert.fail('self must not fetch'),
      credentialStore: { get: () => assert.fail('self must not read credentials') },
      casSessionStore: { get: () => assert.fail('self must not read sessions') },
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } },
    });
    assert.equal(stderr, '');
    return { exit, payload: JSON.parse(stdout) };
  }
  return { directory, env, target, invoke };
}

test('self skill status and dry run are offline and leave missing paths untouched', async context => {
  const { env, target, invoke } = harness(context);
  const missing = await invoke('skill', 'status');
  assert.equal(missing.exit, 0);
  assert.equal(missing.payload.data.status, 'missing');
  assert.equal(missing.payload.data.package_version, version);
  assert.equal(missing.payload.data.target, target);

  const dry = await invoke('skill', 'sync', '--dry-run');
  assert.equal(dry.payload.data.dry_run, true);
  assert.ok(dry.payload.data.changes.add.includes('SKILL.md'));
  assert.ok(dry.payload.data.changes.add.includes('references/tronclass.md'));
  const unconfirmed = await invoke('skill', 'sync');
  assert.equal(unconfirmed.payload.error.code, 'CONFIRMATION_REQUIRED');
  const contradictory = await invoke('skill', 'sync', '--dry-run', '--yes');
  assert.equal(contradictory.payload.error.code, 'INVALID_INPUT');
  assert.equal(fs.existsSync(env.CODEX_HOME), false);
  assert.equal(fs.existsSync(env.CSUCLI_DATA_DIR), false);

  const synced = await invoke('skill', 'sync', '--yes');
  assert.equal(synced.exit, 0);
  assert.equal(synced.payload.data.applied, true);
  assert.equal(synced.payload.data.installed_version, version);
  const installed = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
  assert.equal(installed, fs.readFileSync(path.join(__dirname, '../skills/csucli/SKILL.md'), 'utf8'));
  assert.equal((await invoke('skill', 'status')).payload.data.status, 'current');
  assert.equal((await invoke('skill', 'sync', '--yes')).payload.data.applied, false);
});

test('Skill sync adopts matching files without replacing unrelated references', async context => {
  const { target, invoke } = harness(context);
  const manual = path.join(target, 'references', 'personal.md');
  fs.mkdirSync(path.dirname(manual), { recursive: true });
  fs.writeFileSync(manual, 'local only');
  fs.copyFileSync(path.join(__dirname, '../skills/csucli/SKILL.md'), path.join(target, 'SKILL.md'));
  assert.equal((await invoke('skill', 'status')).payload.data.status, 'outdated');
  const synced = await invoke('skill', 'sync', '--yes');
  assert.equal(synced.payload.data.applied, true);
  assert.ok(!synced.payload.data.changes.add.includes('SKILL.md'));
  assert.equal(fs.readFileSync(manual, 'utf8'), 'local only');
});

test('Skill sync refuses unmanaged differences, edited and removed managed files', async context => {
  const { target, invoke } = harness(context);
  fs.mkdirSync(target, { recursive: true });
  const entry = path.join(target, 'SKILL.md');
  fs.writeFileSync(entry, 'manual skill');
  const dry = await invoke('skill', 'sync', '--dry-run');
  assert.equal(dry.payload.data.status, 'conflict');
  assert.deepEqual(dry.payload.data.conflicts, ['SKILL.md']);
  const refused = await invoke('skill', 'sync', '--yes');
  assert.equal(refused.payload.error.code, 'SKILL_CONFLICT');
  assert.equal(fs.readFileSync(entry, 'utf8'), 'manual skill');
  assert.deepEqual(fs.readdirSync(target), ['SKILL.md']);

  fs.unlinkSync(entry);
  assert.equal((await invoke('skill', 'sync', '--yes')).exit, 0);
  fs.writeFileSync(entry, 'new user changes');
  const reference = path.join(target, 'references', 'tronclass.md');
  fs.unlinkSync(reference);
  const edited = await invoke('skill', 'sync', '--yes');
  assert.deepEqual(edited.payload.error.details.conflicts, ['SKILL.md', 'references/tronclass.md']);
  assert.equal(fs.readFileSync(entry, 'utf8'), 'new user changes');
  assert.equal(fs.existsSync(reference), false);
});

test('Skill sync updates and removes only intact tracked files', context => {
  const { directory, env, target } = harness(context);
  const bundle = path.join(directory, 'bundle');
  fs.mkdirSync(bundle);
  fs.writeFileSync(path.join(bundle, 'SKILL.md'), 'first version');
  fs.writeFileSync(path.join(bundle, 'legacy.md'), 'old reference');
  createSkillManager(env, '1.0.0', bundle).sync({ yes: true });
  fs.writeFileSync(path.join(target, 'personal.md'), 'do not touch');

  fs.writeFileSync(path.join(bundle, 'SKILL.md'), 'second version');
  fs.unlinkSync(path.join(bundle, 'legacy.md'));
  fs.writeFileSync(path.join(bundle, 'new.md'), 'new reference');
  const upgraded = createSkillManager(env, '2.0.0', bundle);
  const preview = upgraded.sync({ dryRun: true });
  assert.equal(preview.status, 'outdated');
  assert.deepEqual(preview.changes, { add: ['new.md'], update: ['SKILL.md'], remove: ['legacy.md'] });
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'first version');
  assert.equal(upgraded.sync({ yes: true }).status, 'current');
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'second version');
  assert.equal(fs.readFileSync(path.join(target, 'personal.md'), 'utf8'), 'do not touch');
  assert.equal(fs.existsSync(path.join(target, 'legacy.md')), false);
  assert.equal(upgraded.status().installed_version, '2.0.0');
});

test('Skill sync refuses a linked directory or a malformed management manifest', async context => {
  const { directory, target, invoke } = harness(context);
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(outside);
  fs.mkdirSync(target, { recursive: true });
  const linked = path.join(target, 'references');
  fs.symlinkSync(outside, linked, 'junction');
  assert.equal((await invoke('skill', 'sync', '--yes')).payload.error.code, 'SKILL_UNSAFE_PATH');
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(linked);

  fs.writeFileSync(path.join(target, '.csucli-manifest.json'), '{"format":1}');
  assert.equal((await invoke('skill', 'sync', '--yes')).payload.error.code, 'SKILL_STATE_INVALID');
  assert.equal(fs.existsSync(path.join(target, 'SKILL.md')), false);
});

test('self commands lists actual CLI metadata without loading sessions, skills or the network', async context => {
  const { env, invoke } = harness(context);
  const result = await invoke('commands');
  assert.equal(result.exit, 0);
  const { cli_version, global_options, commands } = result.payload.data;
  assert.equal(cli_version, version);
  assert.ok(global_options.some(option => option.long === '--json' && option.value === 'none'));
  assert.ok(global_options.some(option => option.long === '--no-auto-login' && option.value === 'none'));
  const locate = name => commands.find(command => command.path.join(' ') === name);
  assert.equal(new Set(commands.map(command => command.path.join(' '))).size, commands.length);
  for (const name of ['library search', 'tronclass courses list', 'ecard bills', 'jwc grades', 'mail list', 'news feed', 'txl search']) {
    assert.deepEqual(locate(name).effects, [{ kind: 'session_write' }]);
  }
  assert.deepEqual(locate('library status').effects, []);
  assert.deepEqual(locate('utility balance').effects, []);
  assert.deepEqual(locate('auth login').effects, [{ kind: 'session_write' }]);
  assert.ok(locate('auth login').options.find(option => option.long === '--platform').choices.includes('tronclass'));
  assert.ok(locate('auth login').options.some(option => option.long === '--save-credentials'));
  assert.deepEqual(locate('auth logout').effects, [
    { kind: 'session_write' }, { kind: 'remote_write', when_options: ['--remote', '--platform'] },
  ]);
  assert.deepEqual(locate('mail read').effects, [
    { kind: 'session_write' }, { kind: 'local_write', when_options: ['--save-attachments'] },
  ]);
  assert.deepEqual(locate('jwc exams').effects, [
    { kind: 'session_write' }, { kind: 'local_write', when_options: ['--ics'] },
  ]);
  assert.deepEqual(locate('jwc evaluation show').effects, [{ kind: 'session_write' }]);
  for (const name of ['jwc evaluation answer', 'jwc evaluation submit']) {
    assert.deepEqual(locate(name).effects, [{ kind: 'remote_write' }]);
    assert.equal(locate(name).supports_dry_run, true);
  }
  assert.deepEqual(locate('kxt schedule today').effects, [{ kind: 'session_write' }]);
  assert.ok(locate('kxt login').options.some(option => option.long === '--https-only'));
  assert.deepEqual(locate('kxt checkin appeals').effects, [{ kind: 'session_write' }]);
  assert.deepEqual(locate('kxt checkin appeal').effects, [{ kind: 'remote_write' }]);
  assert.equal(locate('kxt checkin appeal').supports_dry_run, true);
  assert.deepEqual(locate('tronclass rollcall checkin').effects, [{ kind: 'remote_write' }, { kind: 'local_write' }]);
  assert.equal(locate('tronclass rollcall checkin').supports_dry_run, false);
  assert.deepEqual(locate('tronclass homework retract').effects, [{ kind: 'remote_write' }]);
  assert.equal(locate('tronclass homework retract').supports_dry_run, true);
  assert.deepEqual(locate('report skill').effects, []);
  assert.deepEqual(locate('report example').effects, [{ kind: 'local_write' }]);
  assert.deepEqual(locate('report cover').effects, [
    { kind: 'session_write', when_options: ['--course'] }, { kind: 'local_write' },
  ]);
  assert.deepEqual(locate('report fill').effects, [
    { kind: 'session_write', when_options: ['--course'] }, { kind: 'local_write' },
  ]);
  assert.deepEqual(locate('report generate').effects, [{ kind: 'local_write' }]);
  assert.equal(locate('library renew').arguments[0].variadic, true);
  assert.equal(locate('library renew').arguments[0].required, true);
  assert.equal(locate('self skill sync').supports_dry_run, true);

  const filtered = await invoke('commands', 'ecard', 'recharge');
  const recharge = locate('ecard recharge');
  assert.deepEqual(filtered.payload.data.commands, [recharge]);
  assert.deepEqual(recharge.effects, [{ kind: 'remote_write' }]);
  assert.equal(recharge.supports_dry_run, true);
  const amount = recharge.options.find(option => option.long === '--amount');
  assert.equal(amount.flags, '--amount <yuan>');
  assert.equal(amount.required, true);
  assert.equal(amount.value, 'required');

  const group = await invoke('commands', 'jwc', 'gxh');
  assert.ok(group.payload.data.commands.length > 1);
  assert.ok(group.payload.data.commands.every(command => command.path.slice(0, 2).join(' ') === 'jwc gxh'));
  const unknown = await invoke('commands', 'unregistered');
  assert.equal(unknown.exit, 2);
  assert.equal(unknown.payload.error.code, 'INVALID_INPUT');
  assert.equal(fs.existsSync(env.CODEX_HOME), false);
  assert.equal(fs.existsSync(env.CSUCLI_DATA_DIR), false);
});
