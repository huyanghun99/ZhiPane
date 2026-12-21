import { randomUUID } from 'node:crypto';
import type { AiTransformEvent, AiTransformErrorCode, TransformRequest } from '@zhipane/shared';
import { createAiProviderForContext, isAiDisabledError, resolveWorkspaceRuntimeConfig, selectProviderMode } from './ai.service';
import { canEditSpace, canViewSpace } from './permission.service';
import { getPageById } from '../repositories/page.repository';
import { aiSnapshotRepository, type SnapshotScope } from '../repositories/ai-snapshot.repository';
import { buildBudget, estimateTokens } from '../utils/ai-token';
import { sha256 } from '../utils/crypto';
import { planTransform, PlanError, type TransformPlan } from './ai-transform/planner';
import { executeTransform, ExecutorError } from './ai-transform/executor';
import { CallBudget } from './ai-transform/limiter';
import { transformCache, transformSingleFlight } from './ai-transform/cache';

export class TransformServiceError extends Error {
  constructor(public readonly code: AiTransformErrorCode, message: string) {
    super(message);
    this.name = 'TransformServiceError';
  }
}

export interface TransformContext {
  userId: string;
  request: TransformRequest;
  signal?: AbortSignal;
}

interface ResolvedSource {
  scope: SnapshotScope;
  content?: { title?: string; contentJson?: unknown; textContent?: string };
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) { controller.abort(); break; }
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

/** Read-only actions need view access; actions that may change the note need edit. */
async function assertSpaceAccess(userId: string, spaceId: string, action: string): Promise<void> {
  const mayEdit = action === 'polish' || action === 'translate' || action === 'continue';
  if (!(mayEdit ? await canEditSpace(userId, spaceId) : await canViewSpace(userId, spaceId))) {
    throw new TransformServiceError('FORBIDDEN', '没有该空间的访问权限。');
  }
}

async function assertPageScope(pageId: string | undefined, workspaceId: string, spaceId: string): Promise<void> {
  if (!pageId) return;
  const page = await getPageById(pageId);
  if (!page || page.workspaceId !== workspaceId || page.spaceId !== spaceId) {
    throw new TransformServiceError('FORBIDDEN', '页面与工作区/空间归属不一致。');
  }
}

async function resolveSource(ctx: TransformContext): Promise<ResolvedSource> {
  const { userId, request } = ctx;
  const scope: SnapshotScope = {
    userId,
    workspaceId: request.workspaceId,
    spaceId: request.spaceId,
    pageId: request.pageId,
    draftId: request.draftId
  };
  await assertSpaceAccess(userId, request.spaceId, request.action);

  if (request.source.type === 'page') {
    const pageId = request.source.pageId;
    await assertPageScope(pageId, request.workspaceId, request.spaceId);
    const page = await getPageById(pageId);
    if (!page) throw new TransformServiceError('FORBIDDEN', '页面不存在。');
    if (page.contentVersion !== request.source.contentVersion) {
      throw new TransformServiceError('VERSION_CONFLICT', '页面正文已更新，请重新载入后再发起总结。');
    }
    return {
      scope: { ...scope, pageId },
      content: { title: page.title, contentJson: page.contentJson, textContent: page.textContent ?? '' }
    };
  }

  if (request.source.type === 'snapshot') {
    const snapshot = aiSnapshotRepository.get(request.source.snapshotId, scope);
    if (!snapshot) throw new TransformServiceError('SNAPSHOT_EXPIRED', '临时快照已过期，请重新上传后重试。');
    await assertPageScope(snapshot.pageId, request.workspaceId, request.spaceId);
    return {
      scope,
      content: { title: snapshot.title, contentJson: snapshot.contentJson, textContent: snapshot.textContent }
    };
  }

  await assertPageScope(request.pageId, request.workspaceId, request.spaceId);
  return { scope };
}

export async function createSnapshotForContext(input: {
  userId: string;
  workspaceId: string;
  spaceId: string;
  pageId?: string;
  draftId?: string;
  title: string;
  contentJson: unknown;
  textContent: string;
}) {
  await assertSpaceAccess(input.userId, input.spaceId, 'polish');
  await assertPageScope(input.pageId, input.workspaceId, input.spaceId);
  const record = aiSnapshotRepository.create({
    scope: {
      userId: input.userId,
      workspaceId: input.workspaceId,
      spaceId: input.spaceId,
      pageId: input.pageId,
      draftId: input.draftId
    },
    title: input.title,
    contentJson: input.contentJson,
    textContent: input.textContent
  });
  return { snapshotId: record.snapshotId, hash: record.hash, expiresAt: new Date(record.expiresAt).toISOString() };
}

function mapError(err: unknown): { code: AiTransformErrorCode; message: string; retryable: boolean } {
  if (err instanceof TransformServiceError) return { code: err.code, message: err.message, retryable: err.code === 'SNAPSHOT_EXPIRED' };
  if (err instanceof ExecutorError) return { code: err.code, message: err.message, retryable: err.code === 'UPSTREAM_ERROR' };
  if (err instanceof PlanError) return { code: err.code, message: err.message, retryable: false };
  if (err instanceof Error && (err.name === 'AbortError' || err.message === 'CANCELLED' || err.message === '消费者已取消')) {
    return { code: 'CANCELLED', message: '请求已取消。', retryable: true };
  }
  return { code: 'UPSTREAM_ERROR', message: err instanceof Error ? err.message : String(err), retryable: true };
}

class EventQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    this.items.push(item);
    this.waiters.shift()?.();
  }

  close(): void {
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()?.();
  }

  async *iterate(): AsyncGenerator<T> {
    for (;;) {
      if (this.items.length) { yield this.items.shift()!; continue; }
      if (this.closed) return;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }
}

function cacheKeyScope(scope: SnapshotScope): string {
  return sha256(JSON.stringify({
    userId: scope.userId,
    workspaceId: scope.workspaceId,
    spaceId: scope.spaceId,
    pageId: scope.pageId ?? null,
    draftId: scope.draftId ?? null
  }));
}

/**
 * Unified transform pipeline: meta → progress* → token* → done | error.
 * No RAG session, citation, activity event or index task is touched here.
 */
export async function* runTransform(ctx: TransformContext): AsyncGenerator<AiTransformEvent> {
  const requestId = ctx.request.requestId ?? randomUUID();
  const started = Date.now();
  const stats = { cacheHits: 0, modelCalls: 0 };
  let stage = 'source';
  try {
    const resolved = await resolveSource(ctx);
    stage = 'provider';
    const runtime = await resolveWorkspaceRuntimeConfig({
      workspaceId: ctx.request.workspaceId,
      spaceId: ctx.request.spaceId,
      userId: ctx.userId
    });
    const provider = await createAiProviderForContext({
      workspaceId: ctx.request.workspaceId,
      spaceId: ctx.request.spaceId,
      userId: ctx.userId
    });
    const budget = buildBudget(runtime.completionModel);
    const plan: TransformPlan = planTransform({
      action: ctx.request.action,
      source: ctx.request.source,
      options: ctx.request.options,
      model: runtime.completionModel,
      content: resolved.content
    });
    const configFingerprint = sha256(JSON.stringify({
      driver: runtime.driver,
      baseUrl: runtime.baseUrl,
      model: runtime.completionModel,
      policy: runtime.policy,
      budget: [budget.contextWindowTokens, budget.segmentTargetTokens]
    }));
    const mock = process.env.NODE_ENV === 'test' || selectProviderMode(runtime) === 'local';

    yield {
      type: 'meta', requestId, action: ctx.request.action,
      scope: ctx.request.source.type, strategy: plan.strategy,
      segments: plan.pieces.length, estimatedInputTokens: plan.estimatedInputTokens, mock
    };

    stage = 'execute';
    const queue = new EventQueue<AiTransformEvent>();
    const combined = combineSignals(ctx.signal, AbortSignal.timeout(budget.totalTimeoutMs));
    const execution = executeTransform({
      provider,
      userId: ctx.userId,
      action: ctx.request.action,
      options: ctx.request.options,
      plan,
      signal: combined,
      cache: transformCache,
      singleFlight: transformSingleFlight,
      callBudget: new CallBudget(budget, started),
      configFingerprint,
      scope: cacheKeyScope(resolved.scope),
      regenerate: ctx.request.options?.regenerate ?? false,
      redoSegments: ctx.request.options?.redoSegments ?? false,
      onProgress: (progressStage, current, total, message) => queue.push({ type: 'progress', stage: progressStage, current, total, message }),
      onToken: (part) => queue.push({ type: 'token', text: part }),
      stats
    });
    const finished = execution.then((text) => { queue.close(); return text; }, (err) => { queue.close(); throw err; });
    void finished.catch(() => {});

    for await (const event of queue.iterate()) yield event;
    const text = await finished;

    yield {
      type: 'done',
      requestId,
      sourceFingerprint: plan.sourceFingerprint,
      text,
      stats: {
        strategy: plan.strategy,
        segments: plan.pieces.length,
        modelCalls: stats.modelCalls,
        cacheHits: stats.cacheHits,
        estimatedInputTokens: plan.estimatedInputTokens,
        estimatedOutputTokens: estimateTokens(text),
        tokenUsageIsEstimate: true,
        durationMs: Date.now() - started
      }
    };
  } catch (err) {
    if (isAiDisabledError(err)) {
      yield { type: 'error', code: 'AI_DISABLED', message: '当前空间已禁用 AI。', retryable: false, stage };
      return;
    }
    yield { type: 'error', ...mapError(err), stage };
  }
}
