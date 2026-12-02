import { executeTool, toolDefinitions } from './tool.ts';
import type { ApprovalHandler } from './approval.ts';
import type { ChatMessage, LLMProvider, StreamTurnResult, ToolResultItem } from './llm.ts';
import { compactHistory } from './context.ts';
import { formatToolArgsPreview, ui } from './ui.ts';
import { withRetry } from './retry.ts';

export interface RunAgentOptions {
  readonly provider: LLMProvider;
  readonly instructions: string;
  readonly history: ChatMessage[];
  readonly maxSteps?: number;
  readonly confirm?: ApprovalHandler;
  readonly maxHistoryChars?: number;
  readonly signal?: AbortSignal;
}

export async function runAgentTurn(options: RunAgentOptions): Promise<void> {
  const { provider, instructions, history, maxSteps = 20, maxHistoryChars, confirm, signal } = options; // 看起来比较奇怪，是“对象解构赋值”的语法

  for (let step = 1; step <= maxSteps; step++) {
    signal?.throwIfAborted();
    const compacted = compactHistory(
      history,
      maxHistoryChars !== undefined ? { maxChars: maxHistoryChars } : undefined,
    );
    if (compacted.maskedToolCount > 0 || compacted.droppedUnitCount > 0) {
      console.log(
        ui.dim(`\n[上下文压缩] ${compacted.originalChars} -> ${compacted.finalChars} 字符（折叠 ${compacted.maskedToolCount} 条旧工具输出，裁剪 ${compacted.droppedUnitCount} 个旧单元）`),
      );
    }

    let inThinkingBlock = false;
    let hasPrintedPrefix = false;
    let hasEmittedOutput = false;

    let turn: StreamTurnResult;
    try {
      turn = await withRetry(
        () =>
          provider.streamTurn({
            instructions,
            history: compacted.messages,
            tools: toolDefinitions,
            ...(signal ? { signal } : {}),
            onThinkingDelta: (delta) => {
              hasEmittedOutput = true;
              if (!inThinkingBlock) {
                process.stdout.write(ui.thinkingStart());
                inThinkingBlock = true;
              }
              process.stdout.write(delta);
            },
            onTextDelta: (delta) => {
              hasEmittedOutput = true;
              if (inThinkingBlock) {
                process.stdout.write(ui.thinkingEnd());
                inThinkingBlock = false;
              }
              if (!hasPrintedPrefix) {
                process.stdout.write(ui.green('\nAI> '));
                hasPrintedPrefix = true;
              }
              process.stdout.write(delta);
            },
          }),
        {
          ...(signal ? { signal } : {}),
          canRetry: () => !hasEmittedOutput,
          onRetry: ({ attempt, maxRetries, delayMs, reason }) => {
            const sec = (delayMs / 1000).toFixed(1);
            console.warn(
              ui.yellow(`\n[网络波动] ${reason}，${sec}s 后进行第 ${attempt}/${maxRetries} 次重试...`),
            );
          },
        },
      );
    } finally {
      if (inThinkingBlock) {
        process.stdout.write(ui.thinkingEnd());
      }
    }

    if (hasPrintedPrefix) {
      process.stdout.write(ui.thinkingEnd());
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
      signal?.throwIfAborted();
      console.log(
        ui.cyan(`\n[步骤 ${step} · 调用工具] ${call.name}(${formatToolArgsPreview(call.arguments)})`),
      );
      const output = await executeTool(call.name, call.arguments, confirm, signal);
      console.log(ui.dim(`[工具返回] 共 ${output.length} 字符`));

      results.push({
        callId: call.id,
        name: call.name,
        output,
      });
    }

    history.push({ role: 'tool', results });
  }

  console.warn(ui.yellow(`\n[警告] 已达到最大工具调用轮数 (${maxSteps})，自动停止。`));
}