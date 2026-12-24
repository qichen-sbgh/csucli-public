'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CommandError } = require('./errors');

function dataDirectory(env) {
  if (env.CSUCLI_DATA_DIR) {
    const override = env.CSUCLI_DATA_DIR.replace(/^~(?=$|[/\\])/, os.homedir());
    return path.resolve(override);
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'csucli');
  if (process.platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'csucli');
  }
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'csucli');
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new CommandError('STATE_INVALID', `无法读取${label}，请修复文件或重新登录。`);
  }
}

function writeJson(file, data, label) {
  let temporaryDirectory;
  try {
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { mode: 0o700, recursive: true });
    temporaryDirectory = fs.mkdtempSync(path.join(directory, '.csucli-'));
    const temporary = path.join(temporaryDirectory, 'state.json');
    fs.writeFileSync(temporary, `${JSON.stringify(data)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch {
    throw new CommandError('STATE_WRITE_FAILED', `无法保存${label}。`);
  } finally {
    if (temporaryDirectory) {
      try {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
      } catch {}
    }
  }
}

function removeFile(file, label) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new CommandError('STATE_DELETE_FAILED', `无法删除${label}。`);
  }
}

module.exports = { dataDirectory, readJson, removeFile, writeJson };
