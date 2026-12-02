import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentTurn } from '../src/agent.ts';
import type { ChatMessage, LLMProvider, StreamTurnParams, StreamTurnResult } from '../src/llm.ts';

type MockTurnHandler = (params: StreamTurnParams) => Promise<StreamTurnResult> | StreamTurnResult;

/**
 * 剧本式 Mock Provider：
 * 按顺序执行预先编排的响应步骤，并记录每次发给模型的 history 快照。
 */
function createMockProvider(steps: readonly MockTurnHandler[]): {
  readonly provider: LLMProvider;
  readonly receivedHistories: ChatMessage[][];
  getCallCount(): number;
} {
  let callIndex = 0;
  const receivedHistories: ChatMessage[][] = [];

  const provider: LLMProvider = {
    name: 'mock:test-model',
    async streamTurn(params: StreamTurnParams): Promise<StreamTurnResult> {
      // 深拷贝一份快照，避免后续 push 改变历史记录影响断言
      receivedHistories.push(structuredClone([...params.history]));
      const handler = steps[callIndex];
      callIndex++;
      if (!handler) {
        throw new Error(`MockProvider 收到超出预期的第 ${callIndex} 次调用`);
      }
      return await handler(params);
    },
  };

  return {
    provider,
    receivedHistories,
    getCallCount: () => callIndex,
  };
}

describe('runAgentTurn 核心 Agent Loop', () => {
  beforeEach(() => {
    // 静默 Agent 运行过程中的终端日志，保持测试输出干净
    mock.method(console, 'log', () => {});
    mock.method(console, 'warn', () => {});
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it('模型直接回复文本时，一轮即结束并写入 assistant 消息', async () => {
    const mock = createMockProvider([
      () => ({ text: '你好！我可以帮你改代码。', toolCalls: [] }),
    ]);
    const history: ChatMessage[] = [{ role: 'user', content: '你好' }];

    await runAgentTurn({
      provider: mock.provider,
      instructions: 'test system prompt',
      history,
    });

    assert.equal(mock.getCallCount(), 1);
    assert.equal(history.length, 2);
    assert.deepEqual(history[1], {
      role: 'assistant',
      content: '你好！我可以帮你改代码。',
    });
  });

  it('多步工具调用闭环：调 list_dir -> 执行并回喂 -> 模型总结结束', async () => {
    const mock = createMockProvider([
      () => ({
        text: '',
        toolCalls: [{ id: 'call_1', name: 'list_dir', arguments: '{"dirPath":"."}' }],
      }),
      () => ({
        text: '我看到了 package.json 和 src 目录。',
        toolCalls: [],
      }),
    ]);
    const history: ChatMessage[] = [{ role: 'user', content: '看看根目录有什么' }];

    await runAgentTurn({
      provider: mock.provider,
      instructions: 'test system prompt',
      history,
    });

    assert.equal(mock.getCallCount(), 2);
    // 最终 history 应为：[user, assistant(toolCalls), tool, assistant(final)]
    assert.deepEqual(
      history.map((m) => m.role),
      ['user', 'assistant', 'tool', 'assistant'],
    );

    // 验证第 2 次发给模型的 history 中确实包含 list_dir 的真实输出
    const secondCallHistory = mock.receivedHistories[1];
    const toolMsg = secondCallHistory?.[2];
    assert.equal(toolMsg?.role, 'tool');
    assert.match(toolMsg.results[0]?.output ?? '', /package\.json/);
  });

  it('工具参数错误时不崩溃，将错误文本喂回模型完成自愈', async () => {
    const mock = createMockProvider([
      // 第 1 步：模型故意少传了 filePath
      () => ({
        text: '',
        toolCalls: [{ id: 'bad_1', name: 'read_file', arguments: '{}' }],
      }),
      // 第 2 步：模型看到报错后自愈收尾
      () => ({
        text: '抱歉刚才漏传了文件路径，我已修正。',
        toolCalls: [],
      }),
    ]);
    const history: ChatMessage[] = [{ role: 'user', content: '读一下文件' }];

    await runAgentTurn({
      provider: mock.provider,
      instructions: 'test system prompt',
      history,
    });

    assert.equal(mock.getCallCount(), 2);
    const toolMsg = mock.receivedHistories[1]?.[2];
    assert.equal(toolMsg?.role, 'tool');
    assert.match(toolMsg.results[0]?.output ?? '', /必须提供非空字符串 filePath/);
  });

  it('模型持续调用工具时，到达 maxSteps 自动熔断退出', async () => {
    const infiniteToolCall: MockTurnHandler = () => ({
      text: '',
      toolCalls: [{ id: 'loop_call', name: 'list_dir', arguments: '{"dirPath":"."}' }],
    });
    const mock = createMockProvider([
      infiniteToolCall,
      infiniteToolCall,
      infiniteToolCall,
      infiniteToolCall, // 第 4 次不应该被调用
    ]);
    const history: ChatMessage[] = [{ role: 'user', content: '一直查目录' }];

    await runAgentTurn({
      provider: mock.provider,
      instructions: 'test system prompt',
      history,
      maxSteps: 3,
    });

    assert.equal(mock.getCallCount(), 3);
  });

  it('收到 AbortSignal 时立即中断循环，不再发起下一次模型请求', async () => {
    const controller = new AbortController();
    const mock = createMockProvider([
      () => {
        // 模拟模型刚返回 toolCall 时用户按下 Ctrl+C
        controller.abort();
        return {
          text: '',
          toolCalls: [{ id: 'c1', name: 'list_dir', arguments: '{}' }],
        };
      },
      () => ({ text: '不应该执行到这里', toolCalls: [] }),
    ]);
    const history: ChatMessage[] = [{ role: 'user', content: '开始任务' }];

    await assert.rejects(
      () =>
        runAgentTurn({
          provider: mock.provider,
          instructions: 'test system prompt',
          history,
          signal: controller.signal,
        }),
      { name: 'AbortError' },
    );

    assert.equal(mock.getCallCount(), 1);
  });
});
