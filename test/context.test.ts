import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compactHistory, getHistoryStats, truncateHeadTail } from '../src/context.ts';
import type { ChatMessage } from '../src/llm.ts';

/**
 * 协议结构不变量校验器：
 * 1. 每个带 toolCalls 的 assistant 后面必须紧跟一条对应的 tool 消息；
 * 2. 绝不允许出现前面没有 assistant(toolCalls) 的孤立 tool 消息。
 */
function assertValidToolPairing(messages: readonly ChatMessage[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const next = messages[i + 1];
      assert.ok(
        next && next.role === 'tool',
        `索引 ${i} 的 assistant(toolCalls) 后缺少配对的 tool 消息`,
      );
      const expectedIds = msg.toolCalls.map((c) => c.id);
      const actualIds = next.results.map((r) => r.callId);
      assert.deepEqual(actualIds, expectedIds, 'tool_call 与 tool_result 的 callId 必须一一对应');
    }

    if (msg.role === 'tool') {
      const prev = messages[i - 1];
      assert.ok(
        prev && prev.role === 'assistant' && prev.toolCalls && prev.toolCalls.length > 0,
        `索引 ${i} 出现孤立的 tool 消息，API 将报 400`,
      );
    }
  }
}

function makeToolPair(id: string, name: string, output: string): [ChatMessage, ChatMessage] {
  return [
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id, name, arguments: '{}' }],
    },
    {
      role: 'tool',
      results: [{ callId: id, name, output }],
    },
  ];
}

describe('truncateHeadTail 头尾截断', () => {
  it('未超过上限时原样返回', () => {
    assert.equal(truncateHeadTail('hello world', 20), 'hello world');
    assert.equal(truncateHeadTail('exact', 5), 'exact');
  });

  it('maxChars <= 0 时返回空字符串', () => {
    assert.equal(truncateHeadTail('abc', 0), '');
    assert.equal(truncateHeadTail('abc', -10), '');
  });

  it('超限时按 60%/40% 同时保留开头背景与末尾关键报错', () => {
    const head = 'HEAD_START_';
    const middle = 'x'.repeat(200);
    const tail = '_TAIL_ERROR';
    const full = head + middle + tail;

    const result = truncateHeadTail(full, 50);
    assert.ok(result.startsWith(head), '应保留开头部分');
    assert.ok(result.endsWith(tail), '应保留结尾部分');
    assert.match(result, /已省略中间 \d+ 字符/);
  });
});

describe('compactHistory 两阶段上下文压缩', () => {
  it('未超预算时不折叠不淘汰，且返回新数组副本', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好，有什么可以帮你？' },
    ];

    const res = compactHistory(history, { maxChars: 1_000 });
    assert.equal(res.maskedToolCount, 0);
    assert.equal(res.droppedUnitCount, 0);
    assert.notEqual(res.messages, history);
    assert.deepEqual(res.messages, history);
  });

  it('第一阶段：折叠旧的超长工具输出，保留最近 N 条完整，且不修改原 history', () => {
    const oldOutput = 'A'.repeat(500);
    const recentOutput = 'B'.repeat(500);

    const history: ChatMessage[] = [
      { role: 'user', content: '请检查项目' },
      ...makeToolPair('c1', 'read_file', oldOutput),
      ...makeToolPair('c2', 'read_file', recentOutput),
    ];

    const res = compactHistory(history, {
      maxChars: 800,
      keepRecentToolMessages: 1,
      maskedToolThresholdChars: 100,
    });

    assertValidToolPairing(res.messages);
    assert.equal(res.maskedToolCount, 1);
    assert.equal(res.droppedUnitCount, 0);

    // 旧工具输出被折叠
    const firstTool = res.messages[2];
    assert.equal(firstTool?.role, 'tool');
    assert.match(firstTool.results[0]?.output ?? '', /历史工具输出已折叠/);

    // 最近 1 条工具输出完整保留
    const secondTool = res.messages[4];
    assert.equal(secondTool?.role, 'tool');
    assert.equal(secondTool.results[0]?.output, recentOutput);

    // 纯函数验证：原 history 里的输出未被原地篡改
    const originalFirstTool = history[2];
    assert.equal(originalFirstTool?.role, 'tool');
    assert.equal(originalFirstTool.results[0]?.output, oldOutput);
  });

  it('第二阶段：折叠后仍超预算时按原子单元淘汰旧回合，且绝不拆散 tool_call/tool_result', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '第一轮问题：' + 'Q'.repeat(200) },
      ...makeToolPair('old1', 'list_dir', 'F'.repeat(300)),
      { role: 'assistant', content: '第一轮回答：' + 'R'.repeat(200) },
      { role: 'user', content: '第二轮当前问题' },
      ...makeToolPair('new1', 'read_file', 'N'.repeat(250)),
    ];

    const res = compactHistory(history, {
      maxChars: 400,
      keepRecentToolMessages: 1,
      maskedToolThresholdChars: 50,
    });

    assertValidToolPairing(res.messages);
    assert.ok(res.droppedUnitCount > 0, '应淘汰旧回合单元');
    // 淘汰后必须以 user 开头，且锚定第二轮当前问题
    assert.equal(res.messages[0]?.role, 'user');
    assert.equal(res.messages[0].content, '第二轮当前问题');
  });

  it('单轮长任务超预算时：钉住最新 user，淘汰其后最老的工具步骤，且至少保留最后一个单元', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '帮我重构整个模块' },
      ...makeToolPair('step1', 'read_file', '1'.repeat(300)),
      ...makeToolPair('step2', 'read_file', '2'.repeat(300)),
      ...makeToolPair('step3', 'read_file', '3'.repeat(300)),
    ];

    const res = compactHistory(history, {
      maxChars: 420,
      keepRecentToolMessages: 1,
      maskedToolThresholdChars: 100,
    });

    assertValidToolPairing(res.messages);
    assert.ok(res.droppedUnitCount > 0);
    // 最新 user 锚点一定还在第 0 位
    assert.equal(res.messages[0]?.role, 'user');
    assert.equal(res.messages[0].content, '帮我重构整个模块');

    // 最后一步 step3 的完整配对一定保留
    const lastMsg = res.messages[res.messages.length - 1];
    assert.equal(lastMsg?.role, 'tool');
    assert.equal(lastMsg.results[0]?.callId, 'step3');
  });
});

describe('getHistoryStats 会话历史统计', () => {
  it('空历史时各项统计均为 0', () => {
    assert.deepEqual(getHistoryStats([]), {
      messageCount: 0,
      estimatedChars: 0,
      toolCallCount: 0,
    });
  });

  it('正确统计消息条数、估算字符数和工具调用次数（含单次与并行调用）', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '查看项目' }, // 4
      {
        role: 'assistant',
        content: '好的', // 2
        toolCalls: [
          { id: 'c1', name: 'list_dir', arguments: '{}' }, // 8 + 2 = 10
          { id: 'c2', name: 'read_file', arguments: '{"filePath":"a.ts"}' }, // 9 + 19 = 28
        ],
      },
      {
        role: 'tool',
        results: [
          { callId: 'c1', name: 'list_dir', output: 'src/' }, // 8 + 4 = 12
          { callId: 'c2', name: 'read_file', output: 'export {}' }, // 9 + 9 = 18
        ],
      },
      ...makeToolPair('c3', 'search_text', 'match'), // (11 + 2) + (11 + 5) = 29
      { role: 'assistant', content: '完成了' }, // 3
    ];

    assert.deepEqual(getHistoryStats(history), {
      messageCount: 6,
      estimatedChars: 4 + 2 + 10 + 28 + 12 + 18 + 29 + 3,
      toolCallCount: 3,
    });
  });
});
