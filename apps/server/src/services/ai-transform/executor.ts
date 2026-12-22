import type { AiMessage, AiProvider } from '@zhipane/ai';
import type { AiTransformAction, AiTransformOptions } from '@zhipane/shared';
import { AI_TRANSFORM_PROMPT_VERSION } from '@zhipane/shared';
import { transformSystemMessages, directPrompt, segmentPrompt, mergePrompt } from './prompts';
import type { TransformPlan } from './planner';
import { cacheKey, type ResultCache } from './cache';
import { CallBudget, ExecutorError, transformLimiter } from './limiter';
import { estimateTokens } from '../../utils/ai-token';

export { ExecutorError } from './limiter';

/** Control flags must never pollute cache keys for reusable content. */
function contentOptions(options?: AiTransformOptions): AiTransformOptions | undefined {
  if (!options) return undefined;
  const { regenerate: _regenerate, redoSegments: _redoSegments, ...rest } = options;
  return Object.keys(rest).length ? rest : undefined;
}

export interface ExecutorDeps {
  provider: AiProvider;
  userId: string;
  action: AiTransformAction;
  options?: AiTransformOptions;
  plan: TransformPlan;
  signal: AbortSignal;
  cache: ResultCache;
  callBudget: CallBudget;
  configFingerprint: string;
  scope: string;
  regenerate: boolean;
  redoSegments: boolean;
  onProgress: (stage: string, current: number, total: number, message?: string) => void;
  onToken: (text: string) => void;
  stats: { cacheHits: number; modelCalls: number };
}

function textChunks(text: string, size = 48): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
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

export async function executeTransform(deps: ExecutorDeps): Promise<string> {
  switch (deps.plan.strategy) {
    case 'direct': return executeDirect(deps);
    case 'chunked-transform': return executeChunked(deps);
    case 'hierarchical-summary': return executeHierarchical(deps);
  }
}

/** Cached, single-flight, budgeted and cancellable model call. */
async function callModel(
  deps: ExecutorDeps,
  messages: AiMessage[],
  keySalt: string,
  estimatedInputTokens: number,
  stage: string,
  emitTokens: boolean,
  skipCacheRead = false,
  keyOverride?: string
): Promise<string> {
  deps.callBudget.reserve(estimatedInputTokens);
  const key = keyOverride ?? cacheKey([
    'transform-result', deps.scope, deps.configFingerprint, AI_TRANSFORM_PROMPT_VERSION,
    keySalt, deps.action, contentOptions(deps.options), messages
  ]);
  if (!deps.redoSegments && !skipCacheRead) {
    const cached = deps.cache.get<string>(key);
    if (cached !== undefined) {
      deps.callBudget.refund(estimatedInputTokens);
      deps.stats.cacheHits++;
      if (emitTokens) for (const part of textChunks(cached)) deps.onToken(part);
      return cached;
    }
  }

  let result: string;
  try {
    // One request owns exactly one limiter slot and one upstream stream. A
    // cross-request shared flight cannot broadcast tokens to late subscribers
    // and would double-count model calls; check an already-aborted signal
    // before acquiring so cancellation never starts an upstream request.
    if (deps.signal.aborted) throw new Error('CANCELLED');
    const release = await transformLimiter.acquire(deps.userId, deps.signal);
    let finishReason = 'unknown';
    let acc = '';
    try {
      for await (const part of deps.provider.streamText(messages, {
        signal: deps.signal,
        onFinish: (reason) => { finishReason = reason; }
      })) {
        acc += part;
        if (emitTokens) deps.onToken(part);
      }
    } finally {
      release();
    }
    if (deps.signal.aborted) throw new Error('CANCELLED');
    // An incomplete close / upstream error is never a successful output and
    // must never reach the success cache.
    if (finishReason === 'length' || finishReason === 'content_filter' || finishReason === 'incomplete' || finishReason === 'error') {
      throw new ExecutorError('TRUNCATED_OUTPUT', '模型输出不完整，请缩小范围后重试。', stage);
    }
    if (!acc.trim()) throw new ExecutorError('UPSTREAM_ERROR', '模型返回了空结果。', stage);
    result = acc;
  } catch (err) {
    deps.callBudget.refund(estimatedInputTokens);
    throw err;
  }

  if (!deps.redoSegments) deps.cache.set(key, result);
  deps.stats.modelCalls++;
  return result;
}

function executeDirect(deps: ExecutorDeps): Promise<string> {
  const messages = [
    ...transformSystemMessages(deps.action),
    {
      role: 'user' as const,
      content: directPrompt(
        deps.action, deps.plan.primaryText, deps.options,
        deps.plan.headingPath, deps.plan.contextBefore, deps.plan.contextAfter
      )
    }
  ];
  return callModel(
    deps, messages, cacheKey(['direct', deps.plan.sourceFingerprint]),
    deps.plan.estimatedInputTokens, 'direct', true, deps.regenerate
  );
}

async function executeChunked(deps: ExecutorDeps): Promise<string> {
  const pieces = deps.plan.pieces;
  const controller = new AbortController();
  const signal = combineSignals(deps.signal, controller.signal);
  const scoped: ExecutorDeps = { ...deps, signal };

  let completed = 0;
  const results = await mapWithConcurrency(pieces, deps.plan.budget.concurrency, async (piece) => {
    const messages = [
      ...transformSystemMessages(deps.action),
      { role: 'user' as const, content: segmentPrompt(deps.action as 'polish' | 'translate', piece.text, piece.headingPath, deps.options) }
    ];
    const result = await callModel(
      scoped, messages,
      cacheKey(['segment', piece.key, contentOptions(deps.options)]),
      piece.estimatedTokens, 'chunked-transform', false
    );
    deps.onProgress('chunked-transform', ++completed, pieces.length, `正在处理第 ${completed}/${pieces.length} 段`);
    return { index: piece.index, text: result };
  }, () => controller.abort());

  const assembled = results
    .sort((a, b) => a.index - b.index)
    .map((r) => r.text.trim())
    .join('\n\n');
  if (!assembled.trim()) throw new ExecutorError('UPSTREAM_ERROR', '分段结果为空。', 'done');
  for (const part of textChunks(assembled)) deps.onToken(part);
  return assembled;
}

interface SummaryItem {
  key: string;
  text: string;
  estimatedTokens: number;
}

async function executeHierarchical(deps: ExecutorDeps): Promise<string> {
  const pieces = deps.plan.pieces;
  const opts = contentOptions(deps.options);
  // The final result is a pure function of the source segments, so its key can
  // be derived up front — check it BEFORE any segment work is dispatched.
  const finalKey = cacheKey([
    'final-summary', deps.scope, deps.configFingerprint, AI_TRANSFORM_PROMPT_VERSION,
    opts, pieces.map((piece) => piece.key)
  ]);
  if (!deps.regenerate) {
    const cached = deps.cache.get<string>(finalKey);
    if (cached !== undefined) {
      deps.stats.cacheHits++;
      for (const part of textChunks(cached)) deps.onToken(part);
      return cached;
    }
  }

  const controller = new AbortController();
  const signal = combineSignals(deps.signal, controller.signal);
  const scoped: ExecutorDeps = { ...deps, signal };
  let completed = 0;
  const report = (stage: string, total: number, message: string) => {
    deps.onProgress(stage, ++completed, total, message);
  };
  deps.onProgress('segment-summary', 0, pieces.length, '正在分段总结');
  const summaries: SummaryItem[] = await mapWithConcurrency(pieces, deps.plan.budget.concurrency, async (piece) => {
    const messages = [
      ...transformSystemMessages('summarize'),
      { role: 'user' as const, content: segmentPrompt('summarize', piece.text, piece.headingPath, deps.options) }
    ];
    const text = await callModel(
      scoped, messages,
      cacheKey(['segment-summary', piece.key, opts]),
      piece.estimatedTokens, 'segment-summary', false
    );
    report('segment-summary', pieces.length, `正在总结第 ${completed}/${pieces.length} 段`);
    return { key: piece.key, text, estimatedTokens: estimateTokens(text) };
  }, () => controller.abort());

  let current = summaries;
  let level = 1;
  while (current.length > 1 || current[0].estimatedTokens > deps.plan.mergeTargetTokens) {
    if (level > 6) throw new ExecutorError('INPUT_TOO_LARGE', '分层归并仍超出预算，请缩小范围后再试。', 'merge');
    const groups = groupWithinBudget(current, deps.plan.mergeTargetTokens);
    if (groups.length === 1 && groups[0].length === 1) {
      const only = groups[0][0];
      const input = headForMerge(only.text, deps.plan.mergeTargetTokens);
      const messages = [
        ...transformSystemMessages('summarize'),
        { role: 'user' as const, content: mergePrompt([input], 'summarize', { ...deps.options, detail: 'brief' }) }
      ];
      // regenerate skips only the final cache: segment/merge work stays reusable.
      const text = await callModel(
        scoped, messages, cacheKey(['compress', level, only.key, opts]),
        estimateTokens(input), 'merge', false
      );
      report('merge', groups.length, `正在压缩第 ${completed}/${pieces.length + 1} 步`);
      current = [{ key: cacheKey(['compressed', level, only.key]), text, estimatedTokens: estimateTokens(text) }];
    } else {
      current = await mapWithConcurrency(groups, deps.plan.budget.concurrency, async (group) => {
        const joined = group.map((item) => item.text).join('\n\n');
        const key = cacheKey(['group', level, group.map((item) => item.key)]);
        const messages = [
          ...transformSystemMessages('summarize'),
          { role: 'user' as const, content: mergePrompt(joined.split('\n\n'), 'summarize', deps.options) }
        ];
        const text = await callModel(
          scoped, messages, cacheKey(['merge', level, key, opts]),
          estimateTokens(joined), 'merge', false
        );
        report('merge', pieces.length + groups.length, `正在合并第 ${completed - pieces.length}/${groups.length} 组`);
        return { key, text, estimatedTokens: estimateTokens(text) };
      }, () => controller.abort());
    }
    level++;
  }

  const merged = current[0]?.text ?? '';
  if (!merged.trim()) throw new ExecutorError('UPSTREAM_ERROR', '总结结果为空。', 'done');
  const input = headForMerge(merged, deps.plan.mergeTargetTokens);
  const messages = [
    ...transformSystemMessages('summarize'),
    { role: 'user' as const, content: mergePrompt([input], 'summarize', { ...deps.options, detail: 'brief' }) }
  ];
  deps.onProgress('final', completed + 1, completed + 1, '正在生成最终总结');
  // A dedicated final call: regenerate skips exactly this one cache entry while
  // every segment/merge result is still reused.
  // callModel must NOT emit tokens here: the final sequence is emitted once,
  // below, after the complete output has passed all termination checks.
  const finalText = await callModel(
    scoped, messages, 'final-summary', estimateTokens(input), 'final', false, deps.regenerate, finalKey
  );
  for (const part of textChunks(finalText)) deps.onToken(part);
  return finalText;
}

/**
 * Never silently truncate the tail. If a value cannot fit the merge budget,
 * report a budget error so the request fails instead of claiming success with
 * lost information.
 */
function headForMerge(text: string, tokenLimit: number): string {
  const chunks = text.split('\n\n');
  const out: string[] = [];
  let used = 0;
  for (const chunk of chunks) {
    const cost = estimateTokens(chunk);
    if (used + cost > tokenLimit) {
      throw new ExecutorError('INPUT_TOO_LARGE', '摘要归并超出预算，无法完整保留尾部内容，请缩小范围后重试。', 'merge');
    }
    out.push(chunk);
    used += cost;
  }
  return out.join('\n\n');
}

function groupWithinBudget(items: SummaryItem[], tokenLimit: number): SummaryItem[][] {
  const groups: SummaryItem[][] = [];
  let group: SummaryItem[] = [];
  let used = 0;
  for (const item of items) {
    const cost = item.estimatedTokens;
    if (group.length && used + cost > tokenLimit) {
      groups.push(group);
      group = [];
      used = 0;
    }
    group.push(item);
    used += cost;
  }
  if (group.length) groups.push(group);
  return groups;
}

/** Bounded concurrency, original order, fail the whole operation on any error. */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  onFailure?: (error: unknown) => void
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const controller = new AbortController();
  let next = 0;
  let failure: unknown = null;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    for (;;) {
      if (failure || controller.signal.aborted) return;
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index], index);
      } catch (err) {
        // Cancellation is a failure, not a reason to leave a hole in `results`:
        // sparse arrays get silently joined into a "complete" done payload (or
        // crash groupWithinBudget on undefined). Abort peers and fail the whole
        // operation so the caller maps it to CANCELLED.
        if (!failure) {
          failure = err;
          controller.abort();
          onFailure?.(err);
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure;
  return results;
}
