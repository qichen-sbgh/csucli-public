'use strict';

const { invalid } = require('../core/errors');

function optionsFor(command) {
  return command.createHelp().visibleOptions(command).map(option => ({
    flags: option.flags,
    long: option.long ?? null,
    short: option.short ?? null,
    description: option.description,
    required: Boolean(option.mandatory),
    value: option.required ? 'required' : option.optional ? 'optional' : 'none',
    variadic: Boolean(option.variadic),
    ...(option.argChoices && { choices: option.argChoices }),
  }));
}

function describeCommands(program, effectsByCommand, version, prefix = []) {
  const commands = [];
  function visit(group, path) {
    for (const command of group.commands) {
      const names = [...path, command.name()];
      if (!prefix.slice(0, names.length).every((name, index) => names[index] === name)) continue;
      if (names.length >= prefix.length && effectsByCommand.has(command)) {
        const options = optionsFor(command);
        const flags = new Set(options.map(option => option.long));
        const effects = effectsByCommand.get(command);
        if ((flags.has('--yes') || flags.has('--dry-run')) && !effects.length) {
          throw new Error(`Missing effects for ${names.join(' ')}`);
        }
        for (const effect of effects) {
          if (!['remote_write', 'local_write', 'session_write'].includes(effect.kind) ||
              effect.when_options?.some(flag => !flags.has(flag))) {
            throw new Error(`Invalid effects for ${names.join(' ')}`);
          }
        }
        commands.push({
          path: names,
          description: command.description(),
          aliases: command.aliases(),
          arguments: command.registeredArguments.map(argument => ({
            name: argument.name(),
            description: argument.description,
            required: argument.required,
            variadic: argument.variadic,
            ...(argument.argChoices && { choices: argument.argChoices }),
          })),
          options,
          effects,
          supports_dry_run: flags.has('--dry-run'),
        });
      }
      visit(command, names);
    }
  }
  visit(program, []);
  if (!commands.length) throw invalid('未找到匹配的命令路径，请查看 csucli --help。');
  return { cli_version: version, global_options: optionsFor(program), commands };
}

module.exports = { describeCommands };
