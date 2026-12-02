export interface RetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly signal?: AbortSignal;
  readonly canRetry?: () => boolean;
  readonly onRetry?: (info: {
    readonly attempt: number;
    readonly maxRetries: number;
    readonly delayMs: number;
    readonly reason: string;
  }) => void;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 10_000;

export function createAbortError(message: string = '操作已取消'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.name === 'AbortError' ||
    error.name === 'APIUserAbortError' || // OpenAI SDK 中断错误类名
    (error as { code?: unknown }).code === 'ABORT_ERR' // Node readline / timers 中断码
  );
}

function extractHttpStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) {
    return null;
  }
  const rec = error as Record<string, unknown>;
  const status = rec['status'] ?? rec['statusCode'];
  if (typeof status === 'number' && Number.isFinite(status)) {
    return status;
  }
  return null;
}

export function isRetryableError(error: unknown): boolean {
  if (isAbortError(error)) {
    return false;
  }

  const status = extractHttpStatus(error);
  if (status !== null) {
    return status === 408 || status === 429 || (status >= 500 && status < 600);
  }

  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes('fetch failed') ||
      msg.includes('network') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('econnrefused') ||
      msg.includes('enotfound') ||
      msg.includes('socket') ||
      msg.includes('429') ||
      msg.includes('503')
    );
  }

  return false;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError());
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 指数退避 + 随机抖动重试（等待期间可被 AbortSignal 立刻打断）。
 */
export async function withRetry<T>(
  task: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const { signal, canRetry, onRetry } = options;

  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    try {
      return await task();
    } catch (error: unknown) {
      if (
        attempt >= maxRetries ||
        signal?.aborted ||
        !isRetryableError(error) ||
        (canRetry && !canRetry())
      ) {
        throw error;
      }

      attempt++;
      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitterFactor = 0.75 + Math.random() * 0.5;
      const delayMs = Math.round(expDelay * jitterFactor);
      const reason = error instanceof Error ? error.message : String(error);

      onRetry?.({ attempt, maxRetries, delayMs, reason });
      await sleepWithAbort(delayMs, signal);
    }
  }
}