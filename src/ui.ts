const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

function wrap(code: string, text: string): string {
  return USE_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const ui = {
  dim: (text: string): string => wrap('2', text),
  bold: (text: string): string => wrap('1', text),
  red: (text: string): string => wrap('31', text),
  green: (text: string): string => wrap('32', text),
  yellow: (text: string): string => wrap('33', text),
  cyan: (text: string): string => wrap('36', text),
  thinkingStart: (): string => (USE_COLOR ? '\n\x1b[2m[思考]\n' : '\n[思考]\n'),
  thinkingEnd: (): string => (USE_COLOR ? '\x1b[0m\n' : '\n'),
};

/**
 * 截断工具调用参数的单行展示，防止 write_file / edit_file 把大段转义 JSON 刷满终端。
 */
export function formatToolArgsPreview(rawArgs: string, maxChars: number = 120): string {
  const singleLine = rawArgs.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) {
    return singleLine;
  }
  return `${singleLine.slice(0, maxChars)}... (共 ${rawArgs.length} 字符)`;
}

/**
 * 生成带行号与红绿配色的简洁 Diff 预览（兼容 edit_file、覆写文件、新建文件）。
 * 自动裁剪首尾相同上下文（各最多保留 2 行），超出 maxPreviewLines 自动省略。
 */
export function formatDiffPreview(
  oldText: string,
  newText: string,
  startLine: number = 1,
  maxPreviewLines: number = 24,
): string {
  const oldLines = oldText === '' ? [] : oldText.replaceAll('\r\n', '\n').split('\n');
  const newLines = newText === '' ? [] : newText.replaceAll('\r\n', '\n').split('\n');

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const CONTEXT_LINES = 2;
  const ctxBeforeStart = Math.max(0, prefix - CONTEXT_LINES);
  const ctxAfterCount = Math.min(suffix, CONTEXT_LINES);

  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);

  const maxLineNo = Math.max(startLine + oldLines.length, startLine + newLines.length);
  const padWidth = String(maxLineNo).length;
  const pad = (n: number): string => String(n).padStart(padWidth, ' ');

  const output: string[] = [];

  for (let i = ctxBeforeStart; i < prefix; i++) {
    const line = oldLines[i] ?? '';
    output.push(ui.dim(`  ${pad(startLine + i)} | ${line}`));
  }
  for (let i = 0; i < removed.length; i++) {
    const line = removed[i] ?? '';
    output.push(ui.red(`- ${pad(startLine + prefix + i)} | ${line}`));
  }
  for (let i = 0; i < added.length; i++) {
    const line = added[i] ?? '';
    output.push(ui.green(`+ ${pad(startLine + prefix + i)} | ${line}`));
  }
  const afterNewStart = newLines.length - suffix;
  for (let i = 0; i < ctxAfterCount; i++) {
    const line = newLines[afterNewStart + i] ?? '';
    output.push(ui.dim(`  ${pad(startLine + afterNewStart + i)} | ${line}`));
  }

  if (output.length === 0) {
    return ui.dim('  (无行级文本差异)');
  }

  if (output.length > maxPreviewLines) {
    const omitted = output.length - maxPreviewLines;
    return [
      ...output.slice(0, maxPreviewLines),
      ui.dim(`  ... (已省略其余 ${omitted} 行差异)`),
    ].join('\n');
  }

  return output.join('\n');
}