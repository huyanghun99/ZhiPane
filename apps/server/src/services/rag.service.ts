import type { AiMessage, AiFinishReason } from '@zhipane/ai';
import { Citation, RagAnswer, StreamRagEvent } from '@zhipane/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { pages } from '@zhipane/db';
import { createAiProviderForContext, isAiDisabledError } from './ai.service';
import { hybridSearch } from './search.service';
import { canViewPage, canViewSpace, canViewWorkspace } from './permission.service';

const NO_ANSWER_SPACE = '知识库中未找到相关信息。';
const NO_ANSWER_PAGE = '当前页面中未找到相关内容。';

export class RagScopeError extends Error {
  constructor(public readonly status: 400 | 403 | 404, message: string) {
    super(message);
    this.name = 'RagScopeError';
  }
}

/**
 * RAG is only legal for ONE explicitly named, readable space. Historical
 * callers that omit the scope (or pass only a pageId) must be rejected rather
 * than quietly widening to a workspace-wide cloud context.
 */
export async function resolveRagScope(params: {
  userId: string;
  workspaceId: string;
  spaceId?: string;
  pageId?: string;
}): Promise<{ spaceId: string; pageId?: string }> {
  if (!params.spaceId) {
    throw new RagScopeError(400, 'spaceId is required for RAG');
  }
  if (!(await canViewWorkspace(params.userId, params.workspaceId))) {
    throw new RagScopeError(403, 'Forbidden');
  }
  if (!(await canViewSpace(params.userId, params.spaceId))) {
    throw new RagScopeError(403, 'Forbidden');
  }
  if (params.pageId) {
    const [page] = await db.select().from(pages).where(and(
      eq(pages.id, params.pageId),
      eq(pages.workspaceId, params.workspaceId),
      isNull(pages.deletedAt),
      sql`${pages.status} <> 'deleted'`
    )).limit(1);
    if (!page) throw new RagScopeError(404, 'Page not found');
    if (page.spaceId !== params.spaceId) throw new RagScopeError(403, 'pageId does not belong to the requested space');
    if (!(await canViewPage(params.userId, params.pageId))) throw new RagScopeError(403, 'Forbidden');
  }
  return { spaceId: params.spaceId, pageId: params.pageId };
}

type RagHistory = { role: 'user' | 'assistant'; content: string }[];
type RagQueryParams = { query: string; history?: RagHistory };

/** Short follow-ups ("第二点展开说说") need the previous question for retrieval. */
function retrievalQuery(params: RagQueryParams): string {
  const lastUser = params.history?.slice().reverse().find((m) => m.role === 'user');
  return lastUser && params.query.trim().length < 20
    ? `${lastUser.content} ${params.query}`
    : params.query;
}

/** System prompt + recent turns + the current context/question, in that order. */
function ragMessages(params: RagQueryParams, context: string): AiMessage[] {
  return [
    { role: 'system', content: 'You answer strictly from the provided knowledge base context. Cite sources using [1], [2]. If context is insufficient, say so clearly.' },
    ...(params.history?.slice(-6).map((m): AiMessage => ({ role: m.role, content: m.content })) ?? []),
    { role: 'user', content: `Context:\n${context}\n\nQuestion:\n${params.query}` }
  ];
}

export async function askRag(params: {
  userId: string;
  workspaceId: string;
  spaceId?: string;
  query: string;
  history?: RagHistory;
  limit: number;
  extendedThinking: boolean;
  pageId?: string;
}): Promise<RagAnswer> {
  const results = await hybridSearch({ ...params, query: retrievalQuery(params) });
  if (results.length === 0) {
    return { answer: params.pageId ? NO_ANSWER_PAGE : NO_ANSWER_SPACE, citations: [], usedExtendedThinking: false };
  }

  const context = results.map((r, i) => `[${i + 1}] ${r.title}\n${r.content}`).join('\n\n');
  // Every RAG call goes through the context-aware provider so the Space AI
  // policy (local_only / disabled) is always honoured.
  const ai = await createAiProviderForContext({
    workspaceId: params.workspaceId,
    spaceId: params.spaceId,
    userId: params.userId
  });
  const answer = await ai.generateText(ragMessages(params, context));

  const citations: Citation[] = results.map((r) => ({
    pageId: r.pageId,
    topicId: r.topicId,
    chunkId: r.id,
    title: r.title,
    excerpt: r.content.slice(0, 260),
    rank: r.rank,
    score: r.score
  }));

  return { answer, citations, usedExtendedThinking: params.extendedThinking };
}

/**
 * True streaming RAG. Yields Server-Sent-Events in this order so the UI can
 * show provenance *before* the answer text:
 *
 *   1. `sources`   — the full citation list (what the answer is built from)
 *   2. `token`     — answer text, chunk by chunk, as it is generated
 *   3. `citation`  — emitted the moment a `[n]` marker is first seen, so a
 *                      referenced source surfaces exactly when it is used
 *   4. `done`      — final answer + persisted session id
 *   5. `error`     — only on failure (e.g. AI disabled for the space)
 *
 * The function never throws: failures are surfaced as an `error` event so the
 * SSE stream can close gracefully.
 */
export async function* streamRag(params: {
  userId: string;
  workspaceId: string;
  spaceId?: string;
  query: string;
  history?: RagHistory;
  limit: number;
  extendedThinking: boolean;
  pageId?: string;
  signal?: AbortSignal;
}): AsyncGenerator<StreamRagEvent> {
  let citations: Citation[] = [];
  try {
    const results = await hybridSearch({ ...params, query: retrievalQuery(params) });
    citations = results.map((r) => ({
      pageId: r.pageId,
      topicId: r.topicId,
      chunkId: r.id,
      title: r.title,
      excerpt: r.content.slice(0, 260),
      score: r.score
    }));
    // Provenance first: the user sees where the answer comes from before any text.
    yield { type: 'sources', citations };

    if (results.length === 0) {
      const refusal = params.pageId ? NO_ANSWER_PAGE : NO_ANSWER_SPACE;
      for (const part of refusal.match(/.{1,32}/g) ?? [refusal]) {
        yield { type: 'token', text: part };
      }
      yield { type: 'done', answer: refusal };
      return;
    }

    const context = results.map((r, i) => `[${i + 1}] ${r.title}\n${r.content}`).join('\n\n');
    const ai = await createAiProviderForContext({
      workspaceId: params.workspaceId,
      spaceId: params.spaceId,
      userId: params.userId
    });

    let answer = '';
    let finishReason: AiFinishReason = 'unknown' as AiFinishReason;
    const seen = new Set<number>();
    for await (const token of ai.streamText(ragMessages(params, context), {
      signal: params.signal,
      onFinish: (reason) => { finishReason = reason; }
    })) {
      answer += token;
      yield { type: 'token', text: token };
      // Surface a citation the moment its [n] marker first appears.
      const refs = answer.match(/\[(\d+)\]/g) ?? [];
      for (const ref of refs) {
        const idx = Number(ref.slice(1, -1));
        if (!seen.has(idx) && idx >= 1 && idx <= citations.length) {
          seen.add(idx);
          yield { type: 'citation', index: idx, citation: citations[idx - 1] };
        }
      }
    }
    if (finishReason === 'length' || finishReason === 'content_filter' || finishReason === 'incomplete' || finishReason === 'error') {
      yield { type: 'error', message: '模型输出不完整，本次回答未保存。请缩小范围后重试。' };
      return;
    }
    if (!answer.trim()) {
      yield { type: 'error', message: '模型返回了空结果。' };
      return;
    }
    yield { type: 'done', answer };
  } catch (err) {
    if (isAiDisabledError(err)) {
      yield { type: 'error', message: 'AI is disabled for this space' };
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    yield { type: 'error', message };
  }
}
