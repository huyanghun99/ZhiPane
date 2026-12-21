import { env } from '../../env';
import { TransformBudget } from '../../utils/ai-token';

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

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
    const releaseGlobal = await this.global.acquire(signal);
    let user = this.users.get(userId);
    if (!user) {
      user = new Semaphore(env.AI_TRANSFORM_CONCURRENCY_PER_USER);
      this.users.set(userId, user);
    }
    try {
      const releaseUser = await user.acquire(signal);
      return () => { releaseUser(); releaseGlobal(); };
    } catch (err) {
      releaseGlobal();
      throw err;
    }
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

  assertCanCall(estimatedInputTokens: number): void {
    if (Date.now() >= this.deadline) throw new Error('AI 处理超时，请缩小范围后重试。');
    if (this.calls >= this.plan.maxCalls) throw new Error('本次操作模型调用次数超出上限，请选择章节或缩小范围。');
    if (this.inputTokens + estimatedInputTokens > this.plan.maxTotalInputTokens) {
      throw new Error('本次操作输入 token 超出上限，请选择章节或缩小范围。');
    }
  }

  record(estimatedInputTokens: number): void {
    this.calls++;
    this.inputTokens += estimatedInputTokens;
  }
}

export const transformLimiter = new TransformLimiter();
