import type { AiTransformErrorCode } from '@zhipane/shared';
import { env } from '../../env';
import { TransformBudget } from '../../utils/ai-token';

/** Shared by the executor and the budget so both throw the same typed error. */
export class ExecutorError extends Error {
  constructor(public readonly code: AiTransformErrorCode, message: string, public readonly stage: string, public readonly retryable = false) {
    super(message);
    this.name = 'ExecutorError';
  }
}

export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  get idle(): boolean { return this.active === 0 && this.waiters.length === 0; }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error('CANCELLED');
    while (this.active >= this.max) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          signal?.removeEventListener('abort', onAbort);
          const idx = this.waiters.indexOf(waitNext);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error('CANCELLED'));
        };
        const waitNext = () => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            // Hand the freed slot to the next waiter before propagating the
            // cancellation, otherwise the queue stalls with a free slot.
            this.waiters.shift()?.();
            reject(new Error('CANCELLED'));
            return;
          }
          resolve();
        };
        this.waiters.push(waitNext);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (signal?.aborted) throw new Error('CANCELLED');
    }
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.waiters.shift()?.();
    };
  }
}

/** Independent transform concurrency: HTTP rate limits alone are not enough. */
export class TransformLimiter {
  private readonly global = new Semaphore(env.AI_TRANSFORM_CONCURRENCY);
  private readonly users = new Map<string, Semaphore>();

  async acquire(userId: string, signal?: AbortSignal): Promise<() => void> {
    // Per-user first: a single busy user must never occupy every global slot
    // and starve everyone else while waiting for their own turn.
    let user = this.users.get(userId);
    if (!user) {
      user = new Semaphore(env.AI_TRANSFORM_CONCURRENCY_PER_USER);
      this.users.set(userId, user);
    }
    let releaseUser: (() => void) | undefined;
    try {
      releaseUser = await user.acquire(signal);
    } catch (err) {
      this.cleanup(userId, user);
      throw err;
    }
    let releaseGlobal: (() => void) | undefined;
    try {
      releaseGlobal = await this.global.acquire(signal);
    } catch (err) {
      releaseUser();
      this.cleanup(userId, user);
      throw err;
    }
    return () => {
      releaseUser();
      releaseGlobal();
      this.cleanup(userId, user);
    };
  }

  private cleanup(userId: string, semaphore: Semaphore): void {
    if (this.users.get(userId) === semaphore && semaphore.idle) this.users.delete(userId);
  }
}

/** Per-operation model-call and token ceiling, plus a wall-clock deadline. */
export class CallBudget {
  calls = 0;
  inputTokens = 0;
  readonly deadline: number;

  constructor(private readonly plan: TransformBudget, startedAt = Date.now()) {
    this.deadline = startedAt + plan.totalTimeoutMs;
  }

  /** Atomically reserve one call; concurrent workers cannot over-commit. */
  reserve(estimatedInputTokens: number): void {
    if (Date.now() >= this.deadline) {
      throw new ExecutorError('TIMEOUT', 'AI 处理超时，请缩小范围后重试。', 'budget');
    }
    if (this.calls >= this.plan.maxCalls) {
      throw new ExecutorError('INPUT_TOO_LARGE', '本次操作模型调用次数超出上限，请选择章节或缩小范围。', 'budget');
    }
    if (this.inputTokens + estimatedInputTokens > this.plan.maxTotalInputTokens) {
      throw new ExecutorError('INPUT_TOO_LARGE', '本次操作输入 token 超出上限，请选择章节或缩小范围。', 'budget');
    }
    this.calls++;
    this.inputTokens += estimatedInputTokens;
  }

  refund(estimatedInputTokens: number): void {
    this.calls = Math.max(0, this.calls - 1);
    this.inputTokens = Math.max(0, this.inputTokens - estimatedInputTokens);
  }
}

export const transformLimiter = new TransformLimiter();
