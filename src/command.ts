export type SlashCommandName = 'help' | 'status' | 'clear' | 'exit';

export interface SlashCommandDefinition {
  readonly name: SlashCommandName;
  readonly command: `/${SlashCommandName}`;
  readonly aliases?: readonly string[];
  readonly description: string;
}

export interface ParsedSlashCommand {
  readonly name: SlashCommandName;
  readonly raw: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDefinition[] = [
  {
    name: 'help',
    command: '/help',
    description: '列出所有可用斜杠命令',
  },
  {
    name: 'status',
    command: '/status',
    description: '查看当前会话历史统计',
  },
  {
    name: 'clear',
    command: '/clear',
    description: '清空当前会话历史',
  },
  {
    name: 'exit',
    command: '/exit',
    aliases: ['exit'],
    description: '退出程序',
  },
];

const COMMAND_LOOKUP: ReadonlyMap<string, SlashCommandName> = new Map(
  SLASH_COMMANDS.flatMap((def) => {
    const entries: Array<[string, SlashCommandName]> = [[def.command.toLowerCase(), def.name]];
    if (def.aliases) {
      for (const alias of def.aliases) {
        entries.push([alias.toLowerCase(), def.name]);
      }
    }
    return entries;
  }),
);

/**
 * 解析用户输入的斜杠命令（纯函数）。
 * 仅在整行去除首尾空白后完整匹配已知命令或其别名（忽略大小写）时返回结果，
 * 避免将普通对话（如 "exit code 1"、"/clear 是怎么实现的"）或文件路径误判为命令。
 */
export function parseSlashCommand(input: string): ParsedSlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  const matched = COMMAND_LOOKUP.get(trimmed.toLowerCase());
  if (!matched) {
    return null;
  }

  return {
    name: matched,
    raw: trimmed,
  };
}

/**
 * 格式化 /help 展示文本（纯函数）。
 */
export function formatHelpText(
  commands: readonly SlashCommandDefinition[] = SLASH_COMMANDS,
): string {
  const maxWidth = commands.reduce((max, item) => Math.max(max, item.command.length), 0);
  const lines = commands.map((item) => {
    const padded = item.command.padEnd(maxWidth, ' ');
    const aliasText =
      item.aliases && item.aliases.length > 0 ? ` (别名: ${item.aliases.join(', ')})` : '';
    return `  ${padded}  ${item.description}${aliasText}`;
  });
  return ['可用斜杠命令：', ...lines].join('\n');
}
