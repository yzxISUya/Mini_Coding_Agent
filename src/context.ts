import * as fs from 'node:fs/promises';
import * as path from 'node:path';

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