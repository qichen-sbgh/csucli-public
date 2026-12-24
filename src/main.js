#!/usr/bin/env node
'use strict';

const { run } = require('./cli');

if (require.main === module) {
  run(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }, () => {
    process.stderr.write('错误：命令无法启动。\n');
    process.exitCode = 1;
  });
}
