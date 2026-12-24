'use strict';

const { Option } = require('commander');
const { createSkillManager } = require('../core/skill');
const { clean } = require('./output');

function renderSkill(data) {
  const labels = { current: '已配套', missing: '未安装', outdated: '需同步', conflict: '存在本地冲突' };
  const lines = [`Skill：${labels[data.status]}（当前 CLI ${data.package_version}）`, `目录：${clean(data.target)}`];
  if (data.dry_run) lines.push('预览：没有写入任何文件。');
  if (data.applied) lines.push('已同步当前安装包内的 Skill。');
  if (!data.applied) {
    if (data.changes.add.length) lines.push(`新增：${data.changes.add.join('、')}`);
    if (data.changes.update.length) lines.push(`更新：${data.changes.update.join('、')}`);
    if (data.changes.remove.length) lines.push(`移除：${data.changes.remove.join('、')}`);
  }
  if (data.conflicts.length) lines.push(`保留本地修改：${data.conflicts.join('、')}`);
  return lines.join('\n');
}

function registerSelf(program, { env, version, describe }, action) {
  const root = program.command('self').description('管理 csucli 本机配套工具');
  action(root.command('commands').description('离线查看命令参数、写入性质和预览支持')
    .argument('[path...]', '可选命令路径前缀（按空格分隔）'),
  (_, prefix) => describe(prefix));
  const skill = root.command('skill').description('检查或同步当前安装包附带的 Codex Skill');
  const manager = createSkillManager(env, version);
  action(skill.command('status').description('离线检查本机 Skill 是否与当前 CLI 配套'), manager.status, renderSkill);
  action.withEffects({ kind: 'local_write', when_options: ['--yes'] })(
    skill.command('sync').description('只用当前安装包离线同步 Skill，保留本机修改')
      .addOption(new Option('--dry-run', '仅预览，不写入文件').conflicts('yes'))
      .option('--yes', '确认同步'),
    manager.sync, renderSkill);
}

module.exports = { registerSelf };
