export type ProviderKind = 'openai' | 'gemini';

export interface AppConfig {
  readonly provider: ProviderKind;
  readonly apiKey: string;
  readonly baseURL?: string;
  readonly model: string;
}

/**
 * 从环境变量加载应用配置，支持在 openai 与 gemini 之间切换。
 */
export function loadConfig(): AppConfig {
  const rawProvider = process.env.LLM_PROVIDER?.trim().toLowerCase();
  const provider: ProviderKind =
    rawProvider === 'gemini'
      ? 'gemini'
      : rawProvider === 'openai' || !rawProvider
        ? 'openai'
        : (() => {
            throw new Error(`不支持的 LLM_PROVIDER: "${rawProvider}"，请填 openai 或 gemini`);
          })();

  if (provider === 'gemini') {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new Error('缺少环境变量 GEMINI_API_KEY，请检查 .env 文件');
    }
    const model = process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash';
    return { provider, apiKey, model };
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('缺少环境变量 OPENAI_API_KEY，请检查 .env 文件');
  }
  const baseURL = process.env.OPENAI_BASE_URL?.trim() || 'https://api.deepseek.com';
  const model = process.env.OPENAI_MODEL?.trim() || 'deepseek-chat';
  return { provider, apiKey, baseURL, model };
}