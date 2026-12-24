'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { CommandError, object } = require('./errors');
const { writeJson } = require('./storage');

const manifestName = '.csucli-manifest.json';
const skillPath = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*$/;

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function info(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function unsafePath() {
  return new CommandError('SKILL_UNSAFE_PATH', 'Skill 同步路径不是普通文件或目录，未跟随符号链接。');
}

function directoryExists(directory) {
  const stat = info(directory);
  if (stat && !stat.isDirectory()) throw unsafePath();
  return Boolean(stat);
}

function readBundle(directory) {
  const files = new Map();
  function visit(folder, prefix) {
    for (const name of fs.readdirSync(folder).sort()) {
      const relative = `${prefix}${name}`;
      const target = path.join(folder, name);
      if (!skillPath.test(relative)) throw unsafePath();
      if (directoryExistsOrFile(target)) visit(target, `${relative}/`);
      else files.set(relative, fs.readFileSync(target));
    }
  }
  if (!directoryExists(directory)) throw new CommandError('SKILL_BUNDLE_MISSING', '当前安装包缺少 Skill 目录。');
  visit(directory, '');
  if (!files.has('SKILL.md')) throw new CommandError('SKILL_BUNDLE_MISSING', '当前安装包缺少 SKILL.md。');
  return files;
}

function directoryExistsOrFile(target) {
  const stat = info(target);
  if (stat?.isDirectory()) return true;
  if (stat?.isFile()) return false;
  throw unsafePath();
}

function readInstalled(roots, relative) {
  for (const root of roots) {
    if (!directoryExists(root)) return undefined;
  }
  const parts = relative.split('/');
  const filename = parts.pop();
  let directory = roots.at(-1);
  for (const segment of parts) {
    directory = path.join(directory, segment);
    if (!directoryExists(directory)) return undefined;
  }
  const target = path.join(directory, filename);
  const stat = info(target);
  if (!stat) return undefined;
  if (!stat.isFile()) throw unsafePath();
  return fs.readFileSync(target);
}

function readManifest(roots) {
  const bytes = readInstalled(roots, manifestName);
  if (!bytes) return null;
  try {
    const manifest = JSON.parse(bytes);
    if (manifest?.format === 1 && typeof manifest.package_version === 'string' && object(manifest.files) &&
        Object.hasOwn(manifest.files, 'SKILL.md') &&
        Object.entries(manifest.files).every(([name, digest]) =>
          skillPath.test(name) && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))) {
      return manifest;
    }
  } catch {}
  throw new CommandError('SKILL_STATE_INVALID', 'Skill 同步清单损坏，请先备份并检查本机 Skill。');
}

function createSkillManager(env, version, bundleDirectory = path.resolve(__dirname, '../../skills/csucli')) {
  const home = path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const skills = path.join(home, 'skills');
  const target = path.join(skills, 'csucli');
  const roots = [home, skills, target];

  function inspect() {
    if (target === bundleDirectory) throw unsafePath();
    try {
      const bundle = readBundle(bundleDirectory);
      const manifest = readManifest(roots);
      const wanted = new Map([...bundle].map(([name, bytes]) => [name, hash(bytes)]));
      const tracked = new Map(Object.entries(manifest?.files ?? {}));
      const names = [...new Set([...wanted.keys(), ...tracked.keys()])].sort();
      const installed = new Map();
      const changes = { add: [], update: [], remove: [] };
      const conflicts = [];
      for (const name of names) {
        const bytes = readInstalled(roots, name);
        const current = bytes && hash(bytes);
        const desired = wanted.get(name);
        installed.set(name, current);
        if (tracked.has(name) ? current !== tracked.get(name) : current !== undefined && current !== desired) {
          conflicts.push(name);
        } else if (current === undefined) {
          changes.add.push(name);
        } else if (desired === undefined) {
          changes.remove.push(name);
        } else if (current !== desired) {
          changes.update.push(name);
        }
      }
      const status = conflicts.length ? 'conflict'
        : changes.add.length === bundle.size ? 'missing'
          : Object.values(changes).some(list => list.length) ? 'outdated' : 'current';
      return {
        bundle, wanted, installed,
        report: {
          status, target, package_version: version, installed_version: manifest?.package_version ?? null,
          managed: manifest !== null, changes, conflicts,
        },
      };
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw new CommandError('SKILL_READ_FAILED', '无法读取当前安装包或本机 Skill。');
    }
  }

  function sync({ dryRun = false, yes = false } = {}) {
    const { bundle, wanted, installed, report } = inspect();
    if (dryRun) return { ...report, dry_run: true };
    if (!yes) throw new CommandError('CONFIRMATION_REQUIRED', '请先用 --dry-run 预览，确认后加 --yes 同步。', { exit: 2 });
    if (report.conflicts.length) throw new CommandError(
      'SKILL_CONFLICT', '发现 Skill 文件已修改，或与当前包不同且未由 csucli 管理；未写入任何文件。',
      { details: { conflicts: report.conflicts } },
    );
    if (report.status === 'current' && report.installed_version === version) return { ...report, applied: false };

    const { add, update, remove } = report.changes;
    let temporary;
    try {
      if (update.length) temporary = fs.mkdtempSync(path.join(target, '.csucli-sync-'));
      for (const name of [...update, ...remove]) {
        const bytes = readInstalled(roots, name);
        if (!bytes || hash(bytes) !== installed.get(name)) throw unsafePath();
      }
      for (const name of add) {
        const file = path.join(target, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bundle.get(name), { flag: 'wx' });
      }
      for (const name of update) {
        const file = path.join(temporary, 'document');
        fs.writeFileSync(file, bundle.get(name), { flag: 'wx' });
        fs.renameSync(file, path.join(target, name));
      }
      for (const name of remove) fs.unlinkSync(path.join(target, name));
      writeJson(path.join(target, manifestName), {
        format: 1, package_version: version, files: Object.fromEntries(wanted),
      }, 'Skill 同步清单');
    } catch {
      throw new CommandError('SKILL_WRITE_FAILED', 'Skill 同步未完成，请检查本机文件；不要自动重试。');
    } finally {
      if (temporary) {
        try {
          fs.rmSync(temporary, { recursive: true, force: true });
        } catch {}
      }
    }
    return { ...report, status: 'current', installed_version: version, managed: true, applied: true };
  }

  return { status: () => inspect().report, sync };
}

module.exports = { createSkillManager };
