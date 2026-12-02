import type * as readline from 'node:readline/promises';
import { ui } from './ui.ts';

export type ApprovalToolName = 'write_file' | 'edit_file' | 'run_command';

export interface ApprovalRequest {
  readonly toolName: ApprovalToolName;
  readonly summary: string;
  readonly details: string;
  readonly highRisk: boolean;
}

export type ApprovalHandler = (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;

const HIGH_RISK_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[^\s]*r/i,
  /\brmdir\s+\/s\b/i,
  /\bdel\s+\/[a-z]*s/i,
  /\bremove-item\b.*-recurse/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+push\s+.*(--force|-f)\b/i,
  /\bgit\s+clean\s+-[^\s]*f/i,
  /\b(shutdown|reboot|format)\b/i,
  /\.env(?!\.example)\b/i,
];

export function isHighRiskCommand(command: string): boolean {
  return HIGH_RISK_PATTERNS.some((pattern) => pattern.test(command));
}

export function createTerminalApprover(rl: readline.Interface): ApprovalHandler {
  // 按工具名记录本会话“始终允许”，避免允许编辑文件时顺带放开了所有 Shell 命令
  const autoApprovedTools = new Set<ApprovalToolName>();

  return async (req: ApprovalRequest, signal?: AbortSignal): Promise<boolean> => {
    if (!req.highRisk && autoApprovedTools.has(req.toolName)) {
      console.log(ui.dim(`[自动放行 · ${req.toolName}] ${req.summary}`));
      return true;
    }

    const header = req.highRisk
      ? ui.red(ui.bold(`\n[⚠️ 高危操作确认 · ${req.toolName}] ${req.summary}`))
      : ui.yellow(ui.bold(`\n[操作确认 · ${req.toolName}] ${req.summary}`));
    console.log(header);
    if (req.details) {
      console.log(req.details);
    }

    const prompt = req.highRisk
      ? '允许执行吗？[y=同意 / N=拒绝(默认)] > '
      : '允许执行吗？[y=同意 / N=拒绝(默认) / a=本会话同类自动放行] > ';

    while (true) {
      const raw = await (signal ? rl.question(prompt, { signal }) : rl.question(prompt));
      const answer = raw.trim().toLowerCase();

      if (answer === '' || answer === 'n' || answer === 'no') {
        console.log(ui.red('[已拒绝]'));
        return false;
      }
      if (answer === 'y' || answer === 'yes') {
        return true;
      }
      if (!req.highRisk && (answer === 'a' || answer === 'always')) {
        autoApprovedTools.add(req.toolName);
        console.log(ui.green(`[已批准，本会话后续 ${req.toolName} 将自动放行]`));
        return true;
      }

      console.log(
        req.highRisk
          ? '请输入 y 或 n（直接回车默认拒绝）。'
          : '请输入 y、n 或 a（直接回车默认拒绝）。',
      );
    }
  };
}