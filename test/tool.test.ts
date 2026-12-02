import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { executeTool, resolveSafePath } from '../src/tool.ts';
import { createAbortError } from '../src/retry.ts';

describe('resolveSafePath 路径沙箱', () => {
  const workspaceRoot = path.resolve(process.cwd());

  it('允许访问工作区内的正常相对路径', () => {
    const resolved = resolveSafePath('src/agent.ts');
    assert.equal(resolved, path.join(workspaceRoot, 'src', 'agent.ts'));
  });

  it('允许访问工作区根目录 "."', () => {
    const resolved = resolveSafePath('.');
    assert.equal(resolved, workspaceRoot);
  });

  it('拦截通过 ../ 逃逸到工作区之外的路径', () => {
    assert.throws(
      () => resolveSafePath('../outside.txt'),
      /安全拦截：不允许访问工作区之外的路径/,
    );
    assert.throws(
      () => resolveSafePath('src/../../outside.txt'),
      /安全拦截：不允许访问工作区之外的路径/,
    );
  });

  it('拦截指向工作区之外的绝对路径', () => {
    const outsideAbsolute = path.resolve(workspaceRoot, '..', 'secret.txt');
    assert.throws(
      () => resolveSafePath(outsideAbsolute),
      /安全拦截：不允许访问工作区之外的路径/,
    );
  });

  it('拦截敏感 .env 文件，但放行 .env.example', () => {
    assert.throws(
      () => resolveSafePath('.env'),
      /安全拦截：不允许访问敏感环境变量文件/,
    );
    assert.throws(
      () => resolveSafePath('nested/.env.local'),
      /安全拦截：不允许访问敏感环境变量文件/,
    );

    const examplePath = resolveSafePath('.env.example');
    assert.equal(examplePath, path.join(workspaceRoot, '.env.example'));
  });

  it('写模式拦截 .git 与 node_modules，但读模式允许', () => {
    assert.throws(
      () => resolveSafePath('.git/config', 'write'),
      /安全拦截：不允许直接修改受保护目录/,
    );
    assert.throws(
      () => resolveSafePath('node_modules/pkg/index.js', 'write'),
      /安全拦截：不允许直接修改受保护目录/,
    );

    assert.equal(
      resolveSafePath('node_modules/pkg/index.js', 'read'),
      path.join(workspaceRoot, 'node_modules', 'pkg', 'index.js'),
    );
  });
});

describe('executeTool 参数校验与错误自愈', () => {
  it('非法 JSON 或非对象参数不抛异常，而是返回错误信息给模型', async () => {
    const badJson = await executeTool('read_file', '{not valid json');
    assert.match(badJson, /工具参数 JSON 解析失败/);

    const arrayArgs = await executeTool('read_file', '["src/index.ts"]');
    assert.match(arrayArgs, /参数必须是一个 JSON 对象/);
  });

  it('未知工具名与缺失必填参数返回可读错误文本', async () => {
    const unknown = await executeTool('delete_everything', '{}');
    assert.match(unknown, /未知工具：delete_everything/);

    const missingOldText = await executeTool(
      'edit_file',
      JSON.stringify({ filePath: 'a.ts', oldText: '', newText: 'x' }),
    );
    assert.match(missingOldText, /必须提供非空字符串 oldText/);
  });

  it('沙箱拦截错误被捕获为工具返回字符串，而不是让进程崩溃', async () => {
    const res = await executeTool('read_file', JSON.stringify({ filePath: '.env' }));
    assert.match(res, /工具执行失败：安全拦截/);
  });

  it('AbortError 必须继续向外抛出，不能被吞成工具返回文本', async () => {
    await assert.rejects(
      () =>
        executeTool(
          'write_file',
          JSON.stringify({ filePath: 'should-not-write.txt', content: 'hi' }),
          async () => {
            throw createAbortError('用户按了 Ctrl+C');
          },
        ),
      { name: 'AbortError' },
    );
  });
});

describe('edit_file 局部编辑边界', () => {
  const workspaceRoot = path.resolve(process.cwd());
  let tempDir = '';

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(workspaceRoot, '.tmp-test-'));
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  function rel(fileName: string): string {
    return path.relative(workspaceRoot, path.join(tempDir, fileName));
  }

  it('唯一匹配时精准替换并落盘', async () => {
    const target = path.join(tempDir, 'demo.ts');
    await fs.writeFile(target, 'const a = 1;\nconst b = 2;\n', 'utf-8');

    const res = await executeTool(
      'edit_file',
      JSON.stringify({
        filePath: rel('demo.ts'),
        oldText: 'const b = 2;',
        newText: 'const b = 42;',
      }),
    );

    assert.match(res, /已编辑文件/);
    assert.equal(await fs.readFile(target, 'utf-8'), 'const a = 1;\nconst b = 42;\n');
  });

  it('oldText 不存在时报错且保持原文件不变', async () => {
    const target = path.join(tempDir, 'missing.ts');
    const original = 'const x = 1;\n';
    await fs.writeFile(target, original, 'utf-8');

    const res = await executeTool(
      'edit_file',
      JSON.stringify({
        filePath: rel('missing.ts'),
        oldText: 'const y = 2;',
        newText: 'const y = 3;',
      }),
    );

    assert.match(res, /未找到指定的 oldText/);
    assert.equal(await fs.readFile(target, 'utf-8'), original);
  });

  it('oldText 匹配多处（含重叠片段）时报错且不修改文件', async () => {
    const target = path.join(tempDir, 'dup.txt');
    const original = 'aaa\n';
    await fs.writeFile(target, original, 'utf-8');

    const res = await executeTool(
      'edit_file',
      JSON.stringify({
        filePath: rel('dup.txt'),
        oldText: 'aa',
        newText: 'bb',
      }),
    );

    assert.match(res, /找到了 2 处相同的 oldText/);
    assert.equal(await fs.readFile(target, 'utf-8'), original);
  });

  it('oldText 与 newText 完全一致时直接跳过', async () => {
    const target = path.join(tempDir, 'same.txt');
    await fs.writeFile(target, 'hello\n', 'utf-8');

    const res = await executeTool(
      'edit_file',
      JSON.stringify({
        filePath: rel('same.txt'),
        oldText: 'hello',
        newText: 'hello',
      }),
    );

    assert.match(res, /内容完全一致/);
  });

  it('保留原文件 CRLF 换行风格，且不误解析 newText 中的 $& / $$', async () => {
    const target = path.join(tempDir, 'crlf.txt');
    await fs.writeFile(target, 'line1\r\nprice = 10\r\nline3\r\n', 'utf-8');

    const res = await executeTool(
      'edit_file',
      JSON.stringify({
        filePath: rel('crlf.txt'),
        oldText: 'price = 10',
        newText: 'price = "$& and $$100"',
      }),
    );

    assert.match(res, /已编辑文件/);
    assert.equal(
      await fs.readFile(target, 'utf-8'),
      'line1\r\nprice = "$& and $$100"\r\nline3\r\n',
    );
  });

  it('人工审批拒绝时不修改文件，并返回拒绝提示', async () => {
    const target = path.join(tempDir, 'reject.ts');
    const original = 'export const safe = true;\n';
    await fs.writeFile(target, original, 'utf-8');

    const res = await executeTool(
      'edit_file',
      JSON.stringify({
        filePath: rel('reject.ts'),
        oldText: 'safe = true',
        newText: 'safe = false',
      }),
      async () => false,
    );

    assert.match(res, /用户拒绝执行 edit_file/);
    assert.equal(await fs.readFile(target, 'utf-8'), original);
  });
});
