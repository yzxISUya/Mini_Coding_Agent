import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ToolSpec } from './llm.ts';
import { runShellCommand, type ShellCommandResult } from './shell.ts';
import {
  isHighRiskCommand,
  type ApprovalHandler,
  type ApprovalRequest,
} from './approval.ts';
import { truncateHeadTail } from './context.ts';
import { formatDiffPreview } from './ui.ts';
import { isAbortError } from './retry.ts';

export const toolDefinitions: ToolSpec[] = [
  {
    name: 'list_dir',
    description: '列出指定目录下的文件和子目录（自动忽略 node_modules 和 .git）',
    parameters: {
      type: 'object',
      properties: {
        dirPath: {
          type: 'string',
          description: '目录路径（相对当前项目根目录），不传默认 "."',
        },
      },
      required: [],
    },
  },
  {
    name: 'read_file',
    description: '读取文本文件内容（带行号），支持按行号范围分段读取',
    parameters: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: '要读取的文件路径（相对当前项目根目录）',
        },
        startLine: {
          type: 'number',
          description: '起始行号（从 1 开始，可选）',
        },
        endLine: {
          type: 'number',
          description: '结束行号（包含该行，可选）',
        },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'search_text',
    description: '在项目文件中递归搜索指定文本（不区分大小写），返回匹配的文件路径、行号和该行内容',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '要搜索的关键词文本',
        },
        dirPath: {
          type: 'string',
          description: '限制搜索的起始目录（相对项目根目录），不传则搜索整个项目 "."',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'write_file',
    description:
      '创建新文件或完整覆写已有文件（自动创建不存在的父目录）。仅用于新建文件或整文件重写；局部修改已有文件请优先使用 edit_file',
    parameters: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: '要写入的文件路径（相对当前项目根目录）',
        },
        content: {
          type: 'string',
          description: '要写入的完整文本内容',
        },
      },
      required: ['filePath', 'content'],
    },
  },
  {

    name: 'edit_file',
    description:
      '精准局部修改已有文件：用 newText 替换文件中唯一匹配的 oldText。修改前请先调用 read_file 确认上下文；若 oldText 不存在或匹配多处，会报错而不修改文件',
    parameters: {
      type: 'object',
      properties: {
        filePath: {
          type: 'string',
          description: '要编辑的文件路径（相对当前项目根目录）',
        },
        oldText: {
          type: 'string',
          description: '文件中要被替换的原始文本片段，必须与文件内容精确一致且在文件中唯一',
        },
        newText: {
          type: 'string',
          description: '替换后的新文本（传空字符串 "" 表示删除 oldText）',
        },
      },
      required: ['filePath', 'oldText', 'newText'],
    },
  },
  {
    name: 'run_command',
    description:
      '在项目工作区内执行一条终端命令（如 pnpm typecheck、git status 等），返回退出码及 stdout/stderr 输出',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: '要执行的 Shell 命令字符串',
        },
        cwd: {
          type: 'string',
          description: '命令执行目录（相对项目根目录），不传默认 "."',
        },
        timeoutMs: {
          type: 'number',
          description: '超时时间（毫秒），默认 30000，最大 120000',
        },
      },
      required: ['command'],
    },
  },
];

const MAX_TOOL_OUTPUT_CHARS = 8_000;

const WORKSPACE_ROOT = path.resolve(process.cwd());
const IGNORED_DIRS = new Set(['node_modules', '.git']);

function isSecretSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example');
}

export function resolveSafePath(
  inputPath: string,
  mode: 'read' | 'write' = 'read',
): string {
  const resolved = path.resolve(WORKSPACE_ROOT, inputPath);
  const relative = path.relative(WORKSPACE_ROOT, resolved);
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`安全拦截：不允许访问工作区之外的路径 (${inputPath})`);
  }

  if (relative !== '') {
    const segments = relative.split(path.sep);
    if (segments.some(isSecretSegment)) {
      throw new Error(`安全拦截：不允许访问敏感环境变量文件 (${inputPath})`);
    }
    if (mode === 'write' && segments.some((s) => IGNORED_DIRS.has(s.toLowerCase()))) {
      throw new Error(`安全拦截：不允许直接修改受保护目录 (${inputPath})`);
    }
  }

  return resolved;
}

async function listDir(dirPath: string): Promise<string> {
  const targetDir = resolveSafePath(dirPath);
  const entries = await fs.readdir(targetDir, { withFileTypes: true });

  const lines = entries
    .filter((entry) => !isSecretSegment(entry.name) && !IGNORED_DIRS.has(entry.name.toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));

  if (lines.length === 0) {
    return '(空目录)';
  }
  return lines.join('\n');
}

async function readFileWithLines(
  filePath: string,
  startLine?: number,
  endLine?: number,
): Promise<string> {
  const targetFile = resolveSafePath(filePath);
  const content = await fs.readFile(targetFile, 'utf-8');
  const allLines = content.split(/\r?\n/);

  const start = Math.max(1, Math.floor(startLine ?? 1));
  // 默认单次最多读 200 行，防止超大文件撑爆上下文
  const end = Math.min(allLines.length, Math.floor(endLine ?? start + 199));

  if (start > allLines.length) {
    return `文件共 ${allLines.length} 行，起始行 ${start} 超出范围。`;
  }

  const numbered: string[] = [];
  for (let i = start; i <= end; i++) {
    // noUncheckedIndexedAccess 下 allLines[i - 1] 是 string | undefined
    const line = allLines[i - 1] ?? '';
    numbered.push(`${i}: ${line}`);
  }

  return `文件: ${filePath} (第 ${start}-${end} 行 / 共 ${allLines.length} 行)\n${numbered.join('\n')}`;
}

const MAX_SEARCH_RESULTS = 50;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024; // 跳过超过 1MB 的文件

async function searchText(query: string, dirPath: string): Promise<string> {
  const startDir = resolveSafePath(dirPath);
  const matches: string[] = [];
  const lowerQuery = query.toLowerCase();

  async function walk(currentDir: string): Promise<void> {
    if (matches.length >= MAX_SEARCH_RESULTS) {
      return;
    }

    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (matches.length >= MAX_SEARCH_RESULTS) {
        return;
      }
      if (isSecretSegment(entry.name) || IGNORED_DIRS.has(entry.name.toLowerCase())) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        if (stat.size > MAX_SEARCH_FILE_BYTES) {
          continue;
        }

        const content = await fs.readFile(fullPath, 'utf-8');
        // 简单跳过二进制文件（二进制内容通常包含空字节 \0）
        if (content.includes('\0')) {
          continue;
        }

        const lines = content.split(/\r?\n/);
        const relPath = path.relative(WORKSPACE_ROOT, fullPath);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? '';
          if (line.toLowerCase().includes(lowerQuery)) {
            matches.push(`${relPath}:${i + 1}: ${line.trim()}`);
            if (matches.length >= MAX_SEARCH_RESULTS) {
              return;
            }
          }
        }
      }
    }
  }

  await walk(startDir);

  if (matches.length === 0) {
    return `未找到包含 "${query}" 的内容。`;
  }
  const suffix =
    matches.length >= MAX_SEARCH_RESULTS
      ? `\n... (已达到单次最大显示条数 ${MAX_SEARCH_RESULTS}，请缩小搜索范围)`
      : '';
  return matches.join('\n') + suffix;
}

async function writeFileContent(
  filePath: string,
  content: string,
  confirm?: ApprovalHandler,
  signal?: AbortSignal,
): Promise<string> {
  const targetFile = resolveSafePath(filePath, 'write');

  let previousContent: string | null = null;
  try {
    previousContent = await fs.readFile(targetFile, 'utf-8');
  } catch {
    previousContent = null;
  }

  const lineCount = content === '' ? 0 : content.split(/\r?\n/).length;
  const byteCount = Buffer.byteLength(content, 'utf-8');
  const action = previousContent !== null ? '覆写' : '创建';
  const diffPreview = formatDiffPreview(previousContent ?? '', content, 1);

  const approved = await requestApproval(
    confirm, 
    {
    toolName: 'write_file',
    summary: `${action}文件 ${filePath}`,
    details: `  内容规模: ${lineCount} 行 / ${byteCount} 字节\n${diffPreview}`,
    highRisk: false,
    },
    signal, 
  );
  if (!approved) {
    return `用户拒绝执行 write_file (${filePath})。请停止此操作或询问用户意见。`;
  }

  await fs.mkdir(path.dirname(targetFile), { recursive: true });
  await fs.writeFile(targetFile, content, 'utf-8');

  return `已${action}文件: ${filePath}（共 ${lineCount} 行，${byteCount} 字节）`;
}

async function editFileContent(
  filePath: string,
  oldText: string,
  newText: string,
  confirm?: ApprovalHandler,
  signal?: AbortSignal,
): Promise<string> {
  const targetFile = resolveSafePath(filePath, 'write');
  const rawContent = await fs.readFile(targetFile, 'utf-8');

  // 保留原文件换行风格（Windows CRLF 或 Unix LF），内部统一按 LF 匹配
  const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
  const normalizedContent = rawContent.replaceAll('\r\n', '\n');
  const normalizedOld = oldText.replaceAll('\r\n', '\n');
  const normalizedNew = newText.replaceAll('\r\n', '\n');

  if (normalizedOld === normalizedNew) {
    return `未执行修改：oldText 与 newText 内容完全一致 (${filePath})`;
  }

  const firstIndex = normalizedContent.indexOf(normalizedOld);
  if (firstIndex === -1) {
    return `编辑失败：在 ${filePath} 中未找到指定的 oldText。请先调用 read_file 查看最新内容，确保字符与缩进完全一致后重试。`;
  }

  // 检查是否存在第二处匹配（用 +1 而非 +length，连重叠片段也能检出）
  const secondIndex = normalizedContent.indexOf(normalizedOld, firstIndex + 1);
  if (secondIndex !== -1) {
    let count = 2;
    let searchFrom = secondIndex + 1;
    while (true) {
      const nextIndex = normalizedContent.indexOf(normalizedOld, searchFrom);
      if (nextIndex === -1) break;
      count++;
      searchFrom = nextIndex + 1;
    }
    return `编辑失败：在 ${filePath} 中找到了 ${count} 处相同的 oldText，无法确定要修改哪一处。请在 oldText 中多包含几行上下文，使其在文件中唯一。`;
  }

  // 用 slice 拼接而不是 replace，避免 newText 里的 $& / $$ 被误解析
  const updatedNormalized =
    normalizedContent.slice(0, firstIndex) +
    normalizedNew +
    normalizedContent.slice(firstIndex + normalizedOld.length);

  const finalContent =
    eol === '\r\n' ? updatedNormalized.replaceAll('\n', '\r\n') : updatedNormalized;

  // 计算行号与行数摘要返回给模型
  const startLine = normalizedContent.slice(0, firstIndex).split('\n').length;
  const oldLineCount = normalizedOld.split('\n').length;
  const newLineCount = normalizedNew === '' ? 0 : normalizedNew.split('\n').length;

  const diffPreview = formatDiffPreview(normalizedOld, normalizedNew, startLine);

  const approved = await requestApproval(
    confirm,
    {
    toolName: 'edit_file',
    summary: `编辑文件 ${filePath}（第 ${startLine} 行起）`,
    details: `  变更范围: 原 ${oldLineCount} 行 -> 新 ${newLineCount} 行\n${diffPreview}`,
    highRisk: false,
    },
    signal, 
  );
  if (!approved) {
    return `用户拒绝执行 edit_file (${filePath})。请停止此修改或询问用户意见。`;
  }

  await fs.writeFile(targetFile, finalContent, 'utf-8');

  return `已编辑文件: ${filePath}（从第 ${startLine} 行起，原 ${oldLineCount} 行替换为 ${newLineCount} 行）`;
}

async function requestApproval(
  confirm: ApprovalHandler | undefined,
  req: ApprovalRequest,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!confirm) {
    return true;
  }
  return await confirm(req, signal);
}

function formatShellResult(command: string, result: ShellCommandResult): string {
  const parts: string[] = [];
  if (result.timedOut) {
    parts.push(`命令执行超时并已强制终止: ${command}`);
  } else {
    parts.push(`命令: ${command}`);
    parts.push(
      `退出码: ${result.exitCode ?? 'null'}${result.signal ? ` (信号: ${result.signal})` : ''}`,
    );
  }

  if (result.stdout.trim()) {
    parts.push(`--- stdout ---\n${result.stdout.trimEnd()}`);
  }
  if (result.stderr.trim()) {
    parts.push(`--- stderr ---\n${result.stderr.trimEnd()}`);
  }
  if (!result.stdout.trim() && !result.stderr.trim()) {
    parts.push('(无输出)');
  }
  if (result.truncated) {
    parts.push('... (输出过长已截断，请使用更精确的命令或过滤参数)');
  }
  return parts.join('\n');
}

// 统一调度入口：解析参数、校验类型、捕获异常并返回字符串给模型

async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  confirm?: ApprovalHandler, 
  signal?: AbortSignal,
): Promise<string> {
  if (name === 'list_dir') {
    const dirPath =
      typeof args['dirPath'] === 'string' && args['dirPath'].trim()
        ? args['dirPath'].trim()
        : '.';
    return await listDir(dirPath);
  }

  if (name === 'read_file') {
    const filePath = args['filePath'];
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return '工具参数错误：read_file 必须提供非空字符串 filePath';
    }
    const startLine = typeof args['startLine'] === 'number' ? args['startLine'] : undefined;
    const endLine = typeof args['endLine'] === 'number' ? args['endLine'] : undefined;
    return await readFileWithLines(filePath.trim(), startLine, endLine);
  }

  if (name === 'search_text') {
    const query = args['query'];
    if (typeof query !== 'string' || !query.trim()) {
      return '工具参数错误：search_text 必须提供非空字符串 query';
    }
    const dirPath =
      typeof args['dirPath'] === 'string' && args['dirPath'].trim()
        ? args['dirPath'].trim()
        : '.';
    return await searchText(query.trim(), dirPath);
  }

  if (name === 'write_file') {
    const filePath = args['filePath'];
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return '工具参数错误：write_file 必须提供非空字符串 filePath';
    }
    const content = args['content'];
    if (typeof content !== 'string') {
      return '工具参数错误：write_file 必须提供字符串类型的 content';
    }
    return await writeFileContent(filePath.trim(), content, confirm, signal);
  }

  if (name === 'edit_file') {
    const filePath = args['filePath'];
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return '工具参数错误：edit_file 必须提供非空字符串 filePath';
    }
    const oldText = args['oldText'];
    if (typeof oldText !== 'string' || oldText.length === 0) {
      return '工具参数错误：edit_file 必须提供非空字符串 oldText';
    }
    const newText = args['newText'];
    if (typeof newText !== 'string') {
      return '工具参数错误：edit_file 必须提供字符串类型的 newText';
    }
    return await editFileContent(filePath.trim(), oldText, newText, confirm, signal);
  }

  if (name === 'run_command') {
    const command = args['command'];
    if (typeof command !== 'string' || !command.trim()) {
      return '工具参数错误：run_command 必须提供非空字符串 command';
    }
    const cwdInput =
      typeof args['cwd'] === 'string' && args['cwd'].trim()
        ? args['cwd'].trim()
        : '.';
    const safeCwd = resolveSafePath(cwdInput, 'read');
    const timeoutMs =
      typeof args['timeoutMs'] === 'number' && Number.isFinite(args['timeoutMs'])
        ? args['timeoutMs']
        : undefined;

    const trimmedCommand = command.trim();
    const highRisk = isHighRiskCommand(trimmedCommand);
    const approved = await requestApproval(
      confirm, 
      {
      toolName: 'run_command',
      summary: `执行命令: ${trimmedCommand}`,
      details: `  工作目录: ${cwdInput}`,
      highRisk,
      },
      signal,
    );
    if (!approved) {
      return `用户拒绝执行命令: ${trimmedCommand}。请勿擅自重试，先向用户询问下一步方案。`;
    }

    const result = await runShellCommand(trimmedCommand, safeCwd, timeoutMs, signal);
    return formatShellResult(trimmedCommand, result);
  }

  return `未知工具：${name}`;  
}

export async function executeTool(
  name: string,
  rawArgs: string,
  confirm?: ApprovalHandler,
  signal?: AbortSignal,
): Promise<string> {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawArgs || '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return '工具参数错误：参数必须是一个 JSON 对象';
    }
    args = parsed as Record<string, unknown>;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return `工具参数 JSON 解析失败：${msg}`;
  }

  try {
    const output = await dispatchTool(name, args, confirm, signal); // ← 补上 signal
    return truncateHeadTail(output, MAX_TOOL_OUTPUT_CHARS);
  } catch (error: unknown) {
    if (isAbortError(error)) { // ← 挪到这里！
      throw error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    return `工具执行失败：${msg}`;
  }
}
