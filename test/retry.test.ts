import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createAbortError, isAbortError, isRetryableError, withRetry } from '../src/retry.ts';

function makeHttpError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

describe('isRetryableError 与 isAbortError 分类判定', () => {
  it('429 / 408 / 5xx 与常见网络异常应判定为可重试', () => {
    assert.equal(isRetryableError(makeHttpError(429, 'Too Many Requests')), true);
    assert.equal(isRetryableError(makeHttpError(408, 'Request Timeout')), true);
    assert.equal(isRetryableError(makeHttpError(500, 'Internal Server Error')), true);
    assert.equal(isRetryableError(makeHttpError(503, 'Service Unavailable')), true);
    assert.equal(isRetryableError(new Error('fetch failed: ECONNRESET')), true);
  });

  it('400 / 401 / 403 / 404 等客户端错误不可重试', () => {
    assert.equal(isRetryableError(makeHttpError(400, 'Bad Request')), false);
    assert.equal(isRetryableError(makeHttpError(401, 'Unauthorized')), false);
    assert.equal(isRetryableError(makeHttpError(403, 'Forbidden')), false);
    assert.equal(isRetryableError(makeHttpError(404, 'Not Found')), false);
  });

  it('AbortError 永远不可重试', () => {
    const abortErr = createAbortError('503 aborted');
    assert.equal(isAbortError(abortErr), true);
    assert.equal(isRetryableError(abortErr), false);
  });
});

describe('withRetry 指数退避与中断控制', () => {
  it('临时 429/503 错误在重试后成功返回结果', async () => {
    let calls = 0;
    const retryAttempts: number[] = [];

    const value = await withRetry(
      async () => {
        calls++;
        if (calls === 1) throw makeHttpError(429, 'rate limited');
        if (calls === 2) throw makeHttpError(503, 'overloaded');
        return 'ok';
      },
      {
        maxRetries: 3,
        baseDelayMs: 5,
        maxDelayMs: 20,
        onRetry: ({ attempt }) => {
          retryAttempts.push(attempt);
        },
      },
    );

    assert.equal(value, 'ok');
    assert.equal(calls, 3);
    assert.deepEqual(retryAttempts, [1, 2]);
  });

  it('超过 maxRetries 后抛出最后一次错误', async () => {
    let calls = 0;

    await assert.rejects(
      () =>
        withRetry(
          async () => {
            calls++;
            throw makeHttpError(503, `down #${calls}`);
          },
          { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 },
        ),
      /down #3/,
    );

    assert.equal(calls, 3); // 首次 + 2 次重试
  });

  it('遇到 400 等不可重试错误时立刻抛出，不浪费重试次数', async () => {
    let calls = 0;

    await assert.rejects(
      () =>
        withRetry(
          async () => {
            calls++;
            throw makeHttpError(400, 'invalid schema');
          },
          { maxRetries: 3, baseDelayMs: 5 },
        ),
      /invalid schema/,
    );

    assert.equal(calls, 1);
  });

  it('canRetry 返回 false 时（如流已开始输出）阻止重试', async () => {
    let calls = 0;
    let hasEmitted = false;

    await assert.rejects(
      () =>
        withRetry(
          async () => {
            calls++;
            hasEmitted = true;
            throw makeHttpError(503, 'stream broken mid-way');
          },
          {
            maxRetries: 3,
            baseDelayMs: 5,
            canRetry: () => !hasEmitted,
          },
        ),
      /stream broken mid-way/,
    );

    assert.equal(calls, 1);
  });

  it('在退避等待期间收到 AbortSignal 时立刻打断，不等完整个延迟', async () => {
    const controller = new AbortController();
    const start = Date.now();

    await assert.rejects(
      () =>
        withRetry(
          async () => {
            throw makeHttpError(429, 'slow down');
          },
          {
            maxRetries: 3,
            baseDelayMs: 10_000, // 故意设 10 秒，验证是否被立即打断
            maxDelayMs: 10_000,
            signal: controller.signal,
            onRetry: () => {
              setTimeout(() => controller.abort(), 15);
            },
          },
        ),
      { name: 'AbortError' },
    );

    const elapsedMs = Date.now() - start;
    assert.ok(elapsedMs < 1_000, `应立即中断，但实际等待了 ${elapsedMs}ms`);
  });
});
