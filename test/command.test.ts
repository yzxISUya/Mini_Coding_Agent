import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatHelpText,
  parseSlashCommand,
  SLASH_COMMANDS,
} from '../src/command.ts';

describe('parseSlashCommand 斜杠命令解析', () => {
  it('正确解析所有内置斜杠命令', () => {
    assert.deepEqual(parseSlashCommand('/help'), { name: 'help', raw: '/help' });
    assert.deepEqual(parseSlashCommand('/status'), { name: 'status', raw: '/status' });
    assert.deepEqual(parseSlashCommand('/clear'), { name: 'clear', raw: '/clear' });
    assert.deepEqual(parseSlashCommand('/exit'), { name: 'exit', raw: '/exit' });
  });

  it('正确解析命令别名（exit）', () => {
    assert.deepEqual(parseSlashCommand('exit'), { name: 'exit', raw: 'exit' });
  });

  it('忽略首尾空白且大小写不敏感', () => {
    assert.deepEqual(parseSlashCommand('  /HELP\t\n'), { name: 'help', raw: '/HELP' });
    assert.deepEqual(parseSlashCommand(' /Clear '), { name: 'clear', raw: '/Clear' });
    assert.deepEqual(parseSlashCommand('  EXIT  '), { name: 'exit', raw: 'EXIT' });
  });

  it('空字符串或纯空白返回 null', () => {
    assert.equal(parseSlashCommand(''), null);
    assert.equal(parseSlashCommand('   \t\n  '), null);
  });

  it('未知命令、普通文本、文件路径和包含命令词的句子不误判为命令', () => {
    assert.equal(parseSlashCommand('/unknown'), null);
    assert.equal(parseSlashCommand('你好'), null);
    assert.equal(parseSlashCommand('/src/index.ts'), null);
    assert.equal(parseSlashCommand('exit code 1 是什么意思'), null);
    assert.equal(parseSlashCommand('/clear 是怎么实现的'), null);
    assert.equal(parseSlashCommand('/help extra'), null);
  });
});

describe('formatHelpText 帮助文本格式化', () => {
  it('列出所有可用斜杠命令及其说明和别名', () => {
    const text = formatHelpText();
    assert.ok(text.startsWith('可用斜杠命令：'));

    for (const def of SLASH_COMMANDS) {
      assert.ok(text.includes(def.command), `帮助文本应包含 ${def.command}`);
      assert.ok(text.includes(def.description), `帮助文本应包含 ${def.command} 的说明`);
    }

    assert.ok(text.includes('别名: exit'), '帮助文本应标注 /exit 的别名 exit');
  });
});
