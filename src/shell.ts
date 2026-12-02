import { spawn } from 'node:child_process'; // spawn(command, args, options);
import { createAbortError } from './retry.ts';

export interface ShellCommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean; // 表示输出是否被截断
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_CHARS = 64_000;

function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    // Windows 下 child.kill() 只杀外壳 cmd.exe，必须用 taskkill /T /F 杀整棵进程树
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { // eg：taskkill /pid 1234 /T /F
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {
      // 进程可能已提前退出，忽略即可
    });
  } else {
    // Unix 下配合 detached: true，用负 pid 杀整个进程组
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // 万一进程刚好在超时前一瞬间自己退出了，process.kill 会报“找不到进程（ESRCH），所以外层套 try / catch
    }
  }
}

export async function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  abortSignal?: AbortSignal, // ← 新增
): Promise<ShellCommandResult> {
  const safeTimeout = Number.isFinite(timeoutMs)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(timeoutMs)))
    : DEFAULT_TIMEOUT_MS;

  return await new Promise<ShellCommandResult>((resolve, reject) => {
    if (abortSignal?.aborted) { // ← 新增
      reject(createAbortError('命令执行已取消'));
      return;
    }

    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        CI: 'true',
      },
    });

    let stdout = '';
    let stderr = '';
    let capturedChars = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const appendChunk = (target: 'stdout' | 'stderr', chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      const remaining = MAX_CAPTURE_CHARS - capturedChars;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      const slice = text.length > remaining ? text.slice(0, remaining) : text;
      if (text.length > remaining) {
        truncated = true;
      }
      capturedChars += slice.length;
      if (target === 'stdout') {
        stdout += slice;
      } else {
        stderr += slice;
      }
    };

    child.stdout?.on('data', (chunk: Buffer | string) => appendChunk('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer | string) => appendChunk('stderr', chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        killProcessTree(child.pid);
      } else {
        child.kill('SIGKILL');
      }
    }, safeTimeout);

    // ← 新增：按 Ctrl+C 立刻杀子进程树并 reject AbortError
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid !== undefined) {
        killProcessTree(child.pid);
      } else {
        child.kill('SIGKILL');
      }
      reject(createAbortError('命令执行被用户中断'));
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort); // ← 新增
      reject(err);
    });

    child.on('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort); // ← 新增
      resolve({
        exitCode,
        signal,
        timedOut,
        stdout,
        stderr,
        truncated,
      });
    });
  });
}