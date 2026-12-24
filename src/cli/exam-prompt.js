'use strict';

const { clean, fromHtml } = require('./output');
const { confirm } = require('./terminal');

function examPrompt(io, options) {
  return {
    async start(metadata, classroom) {
      io.note(`${classroom ? '课堂测试' : '考试'}：${clean(metadata.title)}`);
      if (metadata.limit_time || metadata.is_timed) {
        io.note('本 CLI 不实现自动保存或超时交卷；请自行留意截止时间。');
      }
      await confirm(io, options, classroom
        ? '进入课堂测试？只对当前开放且尚未提交的题目作答。'
        : '开始考试？可能立即计时并占用一次作答机会。');
    },
    async review(messages) {
      if (!messages.length) return;
      for (const message of messages) io.note(clean(message));
      await confirm(io, options, '继续使用纯文本终端作答？也可以切换到官方客户端。');
    },
    section(item) {
      io.note(fromHtml(item.subject.description));
    },
    async answer(item) {
      if (item.context) io.note(fromHtml(item.context));
      io.note(`${clean(item.type)}：${fromHtml(item.subject.description)}`);
      if ('answer_option_ids' in item.answer) {
        item.options.forEach((option, index) => {
          io.note(`${index + 1}. ${fromHtml(option.content ?? option.description ?? option.text)}`);
        });
        const multiple = item.type === 'multiple_selection';
        while (true) {
          const answer = (await io.ask(multiple ? '选项序号，用逗号分隔（留空跳过）：' : '选项序号（留空跳过）：')).trim();
          if (!answer) return;
          const indexes = answer.split(/[,，\s]+/);
          if ((multiple || indexes.length === 1) &&
              indexes.every(value => /^[1-9]\d*$/.test(value) && Number(value) <= item.options.length)) {
            item.answer.answer_option_ids = [...new Set(indexes.map(value => item.options[Number(value) - 1].id))];
            return;
          }
          io.note('请输入有效的选项序号。');
        }
      } else if ('answers' in item.answer) {
        for (const piece of item.answer.answers) {
          piece.content = (await io.ask(`第 ${piece.sort + 1} 空（留空跳过）：`)).trim();
        }
      } else {
        item.answer.answer = (await io.ask('请输入本人答案（单行，留空跳过）：')).trim();
      }
    },
    async finish({ answered, total }) {
      io.note(`已作答 ${answered}/${total} 道受支持的题。`);
      await confirm(io, options, '确认交卷？提交后通常不能修改。');
    },
    submitSubject: () => confirm(io, options, '提交这道题的答案？'),
    note: message => io.note(clean(message)),
  };
}

module.exports = { examPrompt };
