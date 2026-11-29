import { executeTool, toolDefinitions } from './tool.ts';
import type { ApprovalHandler } from './approval.ts';
import type { ChatMessage, LLMProvider, StreamTurnResult, ToolResultItem } from './llm.ts';

export interface RunAgentOptions {
  readonly provider: LLMProvider;
  readonly instructions: string;
  readonly history: ChatMessage[];
  readonly maxSteps?: number;
  readonly confirm?: ApprovalHandler;
}

export async function runAgentTurn(options: RunAgentOptions): Promise<void> {
  const { provider, instructions, history, maxSteps = 10, confirm } = options;

  for (let step = 1; step <= maxSteps; step++) {
    let inThinkingBlock = false;
    let hasPrintedPrefix = false;

    let turn: StreamTurnResult;
    try {
      turn = await provider.streamTurn({
        instructions,
        history,
        tools: toolDefinitions,
        onThinkingDelta: (delta) => {
          if (!inThinkingBlock) {
            process.stdout.write('\n\x1b[2m[思考]\n');
            inThinkingBlock = true;
          }
          process.stdout.write(delta);
        },
        onTextDelta: (delta) => {
          if (inThinkingBlock) {
            process.stdout.write('\x1b[0m\n');
            inThinkingBlock = false;
          }
          if (!hasPrintedPrefix) {
            process.stdout.write('\nAI> ');
            hasPrintedPrefix = true;
          }
          process.stdout.write(delta);
        },
      });
    } finally {
      if (inThinkingBlock) {
        process.stdout.write('\x1b[0m\n');
      }
    }

    if (hasPrintedPrefix) {
      process.stdout.write('\n');
    }

    if (turn.text || turn.toolCalls.length > 0) {
      history.push({
        role: 'assistant',
        content: turn.text,
        ...(turn.toolCalls.length > 0 ? { toolCalls: turn.toolCalls } : {}),
      });
    }

    // 没有工具调用 → 本轮任务完成，退出 Agent Loop！
    if (turn.toolCalls.length === 0) {
      return;
    }

    // 串行执行工具调用，并把结果打包成一条 tool 消息写回 history
    const results: ToolResultItem[] = [];
    for (const call of turn.toolCalls) {
      console.log(`\n[步骤 ${step} · 调用工具] ${call.name}(${call.arguments})`);
      const output = await executeTool(call.name, call.arguments, confirm);
      console.log(`[工具返回] 共 ${output.length} 字符`);

      results.push({
        callId: call.id,
        name: call.name,
        output,
      });
    }

    history.push({ role: 'tool', results });
  }

  console.warn(`\n[警告] 已达到最大工具调用轮数 (${maxSteps})，自动停止。`);
}