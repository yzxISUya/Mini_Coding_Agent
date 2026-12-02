import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatMessage } from './llm.ts';

const RULE_FILE_CANDIDATES = ['AGENTS.md', 'CLAUDE.md'] as const;
const MAX_RULE_FILE_CHARS = 8_000;

/**
 * Head + Tail 截断：同时保留前 60% 与后 40%，兼顾开头背景与末尾关键报错。
 */
export function truncateHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  if (text.length <= maxChars) {
    return text;
  }

  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = maxChars - headChars;
  const omittedChars = text.length - maxChars;

  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : '';
  return `${head}\n\n... [输出过长，已省略中间 ${omittedChars} 字符，原总长 ${text.length} 字符] ...\n\n${tail}`;
}

async function loadWorkspaceRules(workspaceRoot: string): Promise<{
  readonly fileName: string;
  readonly content: string;
} | null> {
  for (const fileName of RULE_FILE_CANDIDATES) {
    const filePath = path.join(workspaceRoot, fileName);
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const trimmed = raw.trim();
      if (trimmed) {
        return {
          fileName,
          content: truncateHeadTail(trimmed, MAX_RULE_FILE_CHARS),
        };
      }
    } catch {
      // 文件不存在则尝试下一个候选文件名
    }
  }
  return null;
}

export interface SystemPromptResult {
  readonly prompt: string;
  readonly loadedRuleFile: string | null;
}

/**
 * 构建分层 System Prompt：角色与运行环境 + 通用工作原则 + 项目规则文件。
 */
export async function buildSystemPrompt(
  workspaceRoot: string = process.cwd(),
): Promise<SystemPromptResult> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const rules = await loadWorkspaceRules(resolvedRoot);

  const sections: string[] = [
    [
      '你是一个运行在终端里的资深 Coding Agent，请使用简洁、准确的中文回复。',
      '',
      '## 运行环境',
      `- 工作区根目录: ${resolvedRoot}`,
      `- 操作系统: ${process.platform} (${process.arch})`,
      `- Node.js 版本: ${process.version}`,
    ].join('\n'),
    [
      '## 核心工作原则',
      '1. 先查证再下结论：回答项目问题或修改代码前，先用 list_dir、search_text、read_file 阅读真实代码，不要凭空猜测。',
      '2. 精准最小改动：局部修改已有文件时优先使用 edit_file；只有在新建文件或需要重写整个文件时才使用 write_file。',
      '3. 自愈重试：工具返回错误（如 oldText 未匹配、匹配多处或命令报错）时，根据错误信息调整参数重试，不要轻易放弃。',
      '4. 改后验证：完成代码改动后，主动调用 run_command 运行验证命令（如 pnpm typecheck）确认无回归。',
      '5. 尊重人工审批：若用户拒绝了某次写文件或命令执行，立即停止该操作，向用户说明并询问后续方案。',
      '6. 控制上下文消耗：读取大文件时善用 startLine/endLine 分段读取，搜索时尽量通过 dirPath 缩小范围。',
    ].join('\n'),
  ];

  if (rules) {
    sections.push(
      [
        `## 工作区项目规则（来自 ${rules.fileName}）`,
        '以下规则优先级高于默认习惯，请严格遵守：',
        rules.content,
      ].join('\n'),
    );
  }

  return {
    prompt: sections.join('\n\n'),
    loadedRuleFile: rules ? rules.fileName : null,
  };
}

export interface CompactHistoryOptions {
  readonly maxChars?: number;
  readonly keepRecentToolMessages?: number;
  readonly maskedToolThresholdChars?: number; // 单条工具输出超过多少字符才值得被折叠
}

export interface CompactHistoryResult {
  readonly messages: ChatMessage[];
  readonly originalChars: number;
  readonly finalChars: number;
  readonly maskedToolCount: number;
  readonly droppedUnitCount: number;
}

const DEFAULT_MAX_HISTORY_CHARS = 100_000;
const DEFAULT_KEEP_RECENT_TOOL_MESSAGES = 6;
const DEFAULT_MASKED_TOOL_THRESHOLD = 200;

function estimateMessageChars(msg: ChatMessage): number {
  if (msg.role === 'user') {
    return msg.content.length;
  }
  if (msg.role === 'assistant') {
    let total = msg.content.length;
    for (const call of msg.toolCalls ?? []) {
      total += call.name.length + call.arguments.length;
    }
    return total;
  }
  let total = 0;
  for (const res of msg.results) {
    total += res.name.length + res.output.length;
  }
  return total;
}

function estimateTotalChars(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageChars(msg);
  }
  return total;
}

export interface HistoryStats {
  readonly messageCount: number;
  readonly estimatedChars: number;
  readonly toolCallCount: number;
}

/**
 * 统计当前会话历史的消息条数、估算字符数和工具调用次数。
 */
export function getHistoryStats(history: readonly ChatMessage[]): HistoryStats {
  let toolCallCount = 0;
  for (const msg of history) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      toolCallCount += msg.toolCalls.length;
    }
  }
  return {
    messageCount: history.length,
    estimatedChars: estimateTotalChars(history),
    toolCallCount,
  };
}

/**
 * 将消息列表分组为不可拆分的原子单元：
 * assistant(含 toolCalls) 与紧随其后的 tool 必须绑成一个单元，严禁拆散。
 */
function groupIntoAtomicUnits(messages: readonly ChatMessage[]): ChatMessage[][] {
  const units: ChatMessage[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const current = messages[i];
    if (!current) continue;

    if (
      current.role === 'assistant' &&
      current.toolCalls &&
      current.toolCalls.length > 0
    ) {
      const next = messages[i + 1];
      if (next && next.role === 'tool') {
        units.push([current, next]);
        i++; // 跳过已配对的 tool 消息
        continue;
      }
    }
    units.push([current]);
  }
  return units;
}

/**
 * 两阶段上下文压缩（纯函数，不修改原 history）：
 * 1. 保留最近 N 条 tool 输出完整，折叠更早的超长工具结果；
 * 2. 若仍超预算，按原子单元淘汰旧上下文，始终保留最新 user 提问与合法消息配对。
 */
export function compactHistory(
  history: readonly ChatMessage[],
  options: CompactHistoryOptions = {},
): CompactHistoryResult {
  const maxChars = options.maxChars ?? DEFAULT_MAX_HISTORY_CHARS;
  const keepRecentTools =
    options.keepRecentToolMessages ?? DEFAULT_KEEP_RECENT_TOOL_MESSAGES;
  const maskThreshold =
    options.maskedToolThresholdChars ?? DEFAULT_MASKED_TOOL_THRESHOLD;

  const originalChars = estimateTotalChars(history);
  if (originalChars <= maxChars) {
    return {
      messages: [...history],
      originalChars,
      finalChars: originalChars,
      maskedToolCount: 0,
      droppedUnitCount: 0,
    };
  }

  // 第一阶段：Observation Masking（折叠非近期的旧工具输出）
  const toolIndices: number[] = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i]?.role === 'tool') {
      toolIndices.push(i);
    }
  }
  const protectedToolIndices = new Set(
    keepRecentTools > 0 ? toolIndices.slice(-keepRecentTools) : [],
  );

  let maskedToolCount = 0;
  const masked: ChatMessage[] = history.map((msg, idx) => {
    if (msg.role !== 'tool' || protectedToolIndices.has(idx)) {
      return msg;
    }
    let changed = false;
    const newResults = msg.results.map((r) => {
      if (r.output.length <= maskThreshold) {
        return r;
      }
      changed = true;
      maskedToolCount++;
      return {
        callId: r.callId,
        name: r.name,
        output: `[历史工具输出已折叠: ${r.name} 原长 ${r.output.length} 字符，如需详情请重新调用]`,
      };
    });
    return changed ? { role: 'tool', results: newResults } : msg;
  });

  let currentChars = estimateTotalChars(masked);
  if (currentChars <= maxChars) {
    return {
      messages: masked,
      originalChars,
      finalChars: currentChars,
      maskedToolCount,
      droppedUnitCount: 0,
    };
  }

  // 第二阶段：按原子单元淘汰最老内容
  const units = groupIntoAtomicUnits(masked);
  const unitChars = units.map((u) => estimateTotalChars(u));

  // 找到最新一条 user 消息作为任务锚点，绝不丢失
  let lastUserUnitIdx = -1;
  for (let i = units.length - 1; i >= 0; i--) {
    if (units[i]?.[0]?.role === 'user') {
      lastUserUnitIdx = i;
      break;
    }
  }

  const dropped = new Set<number>();

  // 2a. 先淘汰当前任务之前的旧回合单元
  for (let i = 0; i < lastUserUnitIdx && currentChars > maxChars; i++) {
    dropped.add(i);
    currentChars -= unitChars[i] ?? 0;
  }

  // 确保淘汰后开头不是孤立的 assistant/tool，顺延对齐到下一个 user 单元
  if (lastUserUnitIdx > 0) {
    for (let i = 0; i < lastUserUnitIdx; i++) {
      if (dropped.has(i)) continue;
      if (units[i]?.[0]?.role === 'user') break;
      dropped.add(i);
      currentChars -= unitChars[i] ?? 0;
    }
  }

  // 2b. 若单轮长任务本身仍超预算，钉住最新 user，淘汰其后最老的工具步骤（至少保留最后一个单元）
  const startOfCurrentTurn = Math.max(0, lastUserUnitIdx + 1);
  for (let i = startOfCurrentTurn; i < units.length - 1 && currentChars > maxChars; i++) {
    dropped.add(i);
    currentChars -= unitChars[i] ?? 0;
  }

  const finalMessages: ChatMessage[] = [];
  for (let i = 0; i < units.length; i++) {
    if (dropped.has(i)) continue;
    const unit = units[i];
    if (unit) {
      finalMessages.push(...unit);
    }
  }

  return {
    messages: finalMessages,
    originalChars,
    finalChars: estimateTotalChars(finalMessages),
    maskedToolCount,
    droppedUnitCount: dropped.size,
  };
}