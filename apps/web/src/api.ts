import type {
  StreamRagEvent, AiProfile, AiTransformEvent, AiTransformErrorCode,
  AiTransformOptions, SnapshotResponse, TransformRequest
} from '@zhipane/shared';
import type { WikiSuggestion, PageDetail, TopicCandidate, ArchivedPage } from './types';

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(message: string, status: number, data: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

/** Never let a server object (e.g. a ZodError) reach React as a child. */
function bodyText(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value && typeof value === 'object' && depth < 2) {
    const obj = value as Record<string, unknown>;
    const issues = obj.issues;
    if (Array.isArray(issues)) {
      const parts = issues.slice(0, 3).map((issue: unknown) => {
        if (!issue || typeof issue !== 'object') return '';
        const i = issue as Record<string, unknown>;
        const path = Array.isArray(i.path) ? i.path.map(String).join('.') : '';
        return [path, typeof i.message === 'string' ? i.message : ''].filter(Boolean).join(': ');
      }).filter(Boolean);
      if (parts.length) return `参数校验失败：${parts.join('；')}`;
    }
    for (const key of ['error', 'message']) {
      const text = obj[key];
      if (typeof text === 'string' && text) return text;
    }
    if (obj.error && typeof obj.error === 'object') {
      const nested = bodyText(obj.error, depth + 1);
      if (nested) return nested;
    }
    try { return JSON.stringify(obj); } catch { /* circular */ }
  }
  return '';
}

const AI_ERROR_TEXT: Partial<Record<AiTransformErrorCode, string>> = {
  EMPTY_INPUT: '没有可处理的内容。',
  INPUT_TOO_LARGE: '内容超出处理上限，请选择章节或缩小选区。',
  RATE_LIMITED: '请求过于频繁，请稍后再试。',
  FORBIDDEN: '当前空间没有 AI 操作权限。',
  AI_DISABLED: '当前空间已禁用 AI。',
  TIMEOUT: '处理超时，请缩小范围后重试。',
  UPSTREAM_ERROR: '模型请求失败，请重试。'
};

export function aiErrorCodeFrom(status: number, payload: unknown): AiTransformErrorCode {
  const text = bodyText(payload).toLowerCase();
  if (status === 429) return 'RATE_LIMITED';
  if (status === 413) return 'INPUT_TOO_LARGE';
  if (status === 403) return text.includes('disabled') || text.includes('禁用') ? 'AI_DISABLED' : 'FORBIDDEN';
  if (status === 400) {
    return /empty|required|没有|不能为空|必填/.test(text) ? 'EMPTY_INPUT' : 'UPSTREAM_ERROR';
  }
  return 'UPSTREAM_ERROR';
}

function aiErrorMessage(code: AiTransformErrorCode, payload: unknown, fallback = ''): string {
  const raw = bodyText(payload);
  return AI_ERROR_TEXT[code] ?? (raw || fallback || 'AI 请求失败');
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const { headers, ...rest } = options;
  const res = await fetch(path, {
    credentials: 'include',
    ...rest,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) }
  });
  if (!res.ok) {
    let data: unknown = null;
    try { data = await res.json(); } catch { /* non-JSON error body */ }
    throw new ApiError(bodyText(data) || res.statusText, res.status, data);
  }
  return res.json() as Promise<T>;
}

export function post<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: 'POST', body: JSON.stringify(body) });
}

export function get<T>(path: string): Promise<T> {
  return api<T>(path, { method: 'GET' });
}

export function put<T>(path: string, body: unknown, init: RequestInit = {}): Promise<T> {
  return api<T>(path, { method: 'PUT', body: JSON.stringify(body), ...init });
}

export function patch<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
}

export function del<T>(path: string): Promise<T> {
  return api<T>(path, { method: 'DELETE' });
}

/* --------------------------- independent AI transform (text actions) ----- */

export function createAiSnapshot(body: {
  workspaceId: string;
  spaceId: string;
  pageId?: string;
  draftId?: string;
  title?: string;
  contentJson: unknown;
}, signal?: AbortSignal): Promise<SnapshotResponse> {
  return api<SnapshotResponse>('/api/ai/snapshots', {
    method: 'POST', body: JSON.stringify(body), signal
  });
}

/** Consume an SSE body, accepting both LF and CRLF frames and flushing at EOF. */
async function consumeSse(
  res: Response,
  onFrame: (payload: string) => void,
  signal?: AbortSignal
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emit = (part: string) => {
    const trimmed = part.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (payload) onFrame(payload);
  };
  const drain = (final: boolean) => {
    const parts = buffer.replace(/\r\n/g, '\n').split('\n\n');
    buffer = parts.pop() ?? '';
    for (const part of parts) emit(part);
    if (final && buffer.trim()) { emit(buffer); buffer = ''; }
  };
  const onAbort = () => { void reader.cancel().catch(() => { /* already closed */ }); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drain(false);
    }
    buffer += decoder.decode();
    drain(true);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* a pending read owns the lock */ }
  }
}

function retryableAiError(code: AiTransformErrorCode): boolean {
  return code === 'UPSTREAM_ERROR' || code === 'RATE_LIMITED' || code === 'INTERNAL';
}

/**
 * POST /api/ai/transform/stream. No retrieval, citations or chat history.
 * Events: meta → progress* → token* → done | error.
 */
export async function streamAiTransform(
  body: Omit<TransformRequest, 'requestId'> & { requestId?: string; options?: AiTransformOptions },
  onEvent: (event: AiTransformEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch('/api/ai/transform/stream', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok || !res.body) {
    let data: unknown = null;
    if (!res.ok) { try { data = await res.json(); } catch { /* non-JSON error body */ } }
    const code = aiErrorCodeFrom(res.status, data);
    onEvent({
      type: 'error', code,
      message: aiErrorMessage(code, data, res.statusText),
      retryable: retryableAiError(code)
    });
    return;
  }
  await consumeSse(res, (payload) => {
    try { onEvent(JSON.parse(payload) as AiTransformEvent); } catch { /* keep-alive / malformed frame */ }
  }, signal);
}

/* ----------------------------------------------- streaming RAG (SSE) ----- */

/**
 * POST /api/rag/ask/stream and consume the Server-Sent-Events stream.
 * Events are delivered in this order: sources -> token* -> citation* -> done | error.
 * The caller renders provenance first, then the progressively streamed answer.
 * Returns the persisted session id (from the final `done` event).
 */
export async function streamRag(
  body: {
    workspaceId: string;
    spaceId?: string;
    query: string;
    limit?: number;
    extendedThinking?: boolean;
    pageId?: string;
    history?: { role: 'user' | 'assistant'; content: string }[];
  },
  onEvent: (e: StreamRagEvent) => void,
  signal?: AbortSignal
): Promise<{ sessionId?: string }> {
  const res = await fetch('/api/rag/ask/stream', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limit: 5, extendedThinking: false, ...body }),
    signal
  });
  if (!res.ok || !res.body) {
    let data: unknown = null;
    if (!res.ok) { try { data = await res.json(); } catch { /* non-JSON error body */ } }
    onEvent({ type: 'error', message: bodyText(data) || res.statusText });
    return {};
  }

  let sessionId: string | undefined;
  await consumeSse(res, (payload) => {
    try {
      const ev = JSON.parse(payload) as StreamRagEvent;
      if (ev.type === 'done') sessionId = ev.sessionId;
      onEvent(ev);
    } catch { /* ignore malformed keep-alive chunks */ }
  }, signal);
  return { sessionId };
}

/* ------------------------------------------------- AI panel helpers ----- */

export function getAiProfile(pageId: string): Promise<{ profile: AiProfile | null }> {
  return api(`/api/pages/${pageId}/ai-profile`);
}

export function getPageSuggestions(pageId: string): Promise<{ suggestions: WikiSuggestion[] }> {
  return api(`/api/pages/${pageId}/suggestions`);
}

export function undoSuggestion(id: string): Promise<{ suggestion: unknown }> {
  return post(`/api/llm-wiki/suggestions/${id}/undo`, {});
}

export function undoTopic(id: string): Promise<{ topic: unknown }> {
  return post(`/api/llm-wiki/topics/${id}/undo`, {});
}

/* ----------------------------------- candidates (Phase 2) ---------------- */

export function getCandidates(spaceId: string, pageId?: string): Promise<{ candidates: TopicCandidate[] }> {
  const q = pageId ? `?spaceId=${spaceId}&pageId=${pageId}` : `?spaceId=${spaceId}`;
  return api(`/api/llm-wiki/candidates${q}`);
}

export function promoteCandidate(id: string): Promise<{ topic: unknown }> {
  return post(`/api/llm-wiki/candidates/${id}/promote`, {});
}

export function dismissCandidate(id: string): Promise<{ ok: boolean }> {
  return post(`/api/llm-wiki/candidates/${id}/dismiss`, {});
}

/* ----------------------------------- consolidation (Phase 3 / B1.3) ------ */

// Phase B (B1.3): clustering is asynchronous. The endpoint enqueues a
// `space.consolidate_topic_candidates` job and returns its id; poll `getJob`
// for progress, then refresh topics once it succeeds.
export function consolidateSpace(spaceId: string): Promise<{ ok: boolean; jobId: string }> {
  return post(`/api/llm-wiki/spaces/${spaceId}/consolidate`, {});
}

export interface JobStatus {
  id: string;
  type: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress: { done?: number; total?: number; stage?: string };
  entityId: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export function getJob(jobId: string): Promise<JobStatus> {
  return get(`/api/jobs/${jobId}`);
}

/* ----------------------------------- Phase 4: refresh / merge / split ------- */

import type { TopicRefreshDiff, TopicOperation } from './types';

/** Generate an itemised refresh diff for a (stale) Topic without overwriting it. */
export function generateRefreshDiff(topicId: string): Promise<{ ok: boolean; diff: TopicRefreshDiff }> {
  return post(`/api/llm-wiki/topics/${topicId}/refresh-diff`, {});
}

/** Fetch the stored refresh diff (if any) for a Topic. */
export function getRefreshDiff(topicId: string): Promise<{ diff: TopicRefreshDiff | null }> {
  return api(`/api/llm-wiki/topics/${topicId}/refresh-diff`);
}

/** Apply selected items of a refresh diff to a Topic, item-by-item. */
export function applyRefreshDiff(topicId: string, itemIndexes: number[]): Promise<{ ok: boolean; applied: number; topic: unknown }> {
  return post(`/api/llm-wiki/topics/${topicId}/apply-refresh`, { itemIndexes });
}

/** Merge a Topic INTO another (the merged topic becomes a redirect stub). */
export function mergeTopic(topicId: string, targetTopicId: string): Promise<{ ok: boolean; operationId: string; survivor: unknown; merged: unknown }> {
  return post(`/api/llm-wiki/topics/${topicId}/merge`, { targetTopicId });
}

/** Split selected keyPoints of a Topic into a new Topic. */
export function splitTopic(topicId: string, title: string, keyPointIds: string[]): Promise<{ ok: boolean; operationId: string; topic: unknown; parent: unknown }> {
  return post(`/api/llm-wiki/topics/${topicId}/split`, { title, keyPointIds });
}

/** List reversible operations (merge / split) for a Topic. */
export function getTopicOperations(topicId: string): Promise<{ operations: TopicOperation[] }> {
  return api(`/api/llm-wiki/topics/${topicId}/operations`);
}

/** Undo a recorded merge / split operation. */
export function undoTopicOperation(opId: string): Promise<{ ok: boolean }> {
  return post(`/api/llm-wiki/topics/operations/${opId}/undo`, {});
}

/* ----------------------------------- Phase 5: activity / lifecycle --------- */

import type { ActivityStats, LifecycleSuggestion } from './types';

/** Record a real user activity event (search click, citation open, ...). */
export function recordActivity(body: {
  spaceId: string;
  entityType: 'topic' | 'page';
  entityId: string;
  eventType: string;
  metadata?: Record<string, unknown>;
}): Promise<{ ok: boolean }> {
  return post(`/api/llm-wiki/activity`, body);
}

/** Fetch rolled-up activity stats + recent events for a Topic. */
export function getTopicActivity(topicId: string): Promise<{ stats: ActivityStats | null; events: unknown[] }> {
  return api(`/api/llm-wiki/topics/${topicId}/activity`);
}

/** Archive a Topic (deliberate user action — the archive center). */
export function archiveTopic(topicId: string, reason?: string): Promise<{ topic: unknown }> {
  return post(`/api/llm-wiki/topics/${topicId}/archive`, { reason });
}

/** Reactivate an archived Topic (recovery path). */
export function reactivateTopic(topicId: string): Promise<{ topic: unknown }> {
  return post(`/api/llm-wiki/topics/${topicId}/reactivate`, {});
}

/** Phase B (B2.3): soft-delete a Topic (archived with reason 'deleted'). */
export function deleteTopic(topicId: string): Promise<{ ok: boolean }> {
  return del(`/api/llm-wiki/topics/${topicId}`);
}

/** Phase B (B2.1): edit a Topic — rename, edit body, pin, or set lifecycle. */
export function updateTopic(
  topicId: string,
  body: { title?: string; contentJson?: unknown; pinned?: boolean; lifecycleStatus?: string }
): Promise<{ topic: unknown }> {
  return patch(`/api/llm-wiki/topics/${topicId}`, body);
}

/** Phase B (B2.1): toggle pin on a Topic. */
export function pinTopic(topicId: string, pinned: boolean): Promise<{ topic: unknown }> {
  return updateTopic(topicId, { pinned });
}

/** Run the lifecycle evaluation job for a Space (or whole workspace). */
export function evaluateLifecycle(body: { workspaceId?: string; spaceId?: string }): Promise<{ ok: boolean; suggestions: LifecycleSuggestion[] }> {
  return post(`/api/llm-wiki/lifecycle/evaluate`, body);
}

/** List pending lifecycle Suggestions for a Space. */
export function getLifecycleSuggestions(spaceId: string): Promise<{ suggestions: LifecycleSuggestion[] }> {
  return api(`/api/llm-wiki/lifecycle/suggestions?spaceId=${spaceId}`);
}

/* ----------------------------------- Phase B3: archive center ------------------- */

import type { Space } from './types';

/** Update a Space (rename / set lifecycle / kind). */
export function updateSpace(spaceId: string, body: { name?: string; lifecycleStatus?: string; spaceKind?: string }): Promise<{ space: Space }> {
  return patch(`/api/spaces/${spaceId}`, body);
}
/** Dismiss a lifecycle (or any) suggestion — sets status='ignored'. */
export function ignoreSuggestion(id: string): Promise<{ suggestion: WikiSuggestion }> {
  return post(`/api/llm-wiki/suggestions/${id}/ignore`, {});
}
/** B3.3: list archived Topics for a Space (soft-deleted / archived). */
export function getArchivedTopics(spaceId: string): Promise<{ topics: unknown[] }> {
  return api(`/api/llm-wiki/topics?spaceId=${spaceId}&lifecycle=archived`);
}
/** Active (non-archived) Spaces of a Workspace. */
export function listSpaces(workspaceId: string): Promise<{ spaces: Space[] }> {
  return api(`/api/spaces?workspaceId=${workspaceId}`);
}
/** B3.3: list archived Spaces for a Workspace. */
export function getArchivedSpaces(workspaceId: string): Promise<{ spaces: Space[] }> {
  return api(`/api/spaces?workspaceId=${workspaceId}&lifecycle=archived`);
}

/** Cross-device favorites stored per user on the server. */
export function getFavorites(): Promise<{ favorites: string[] }> {
  return get('/api/pages/favorites');
}
export function favoritePage(pageId: string): Promise<{ ok: boolean; favorite: boolean }> {
  return post(`/api/pages/${pageId}/favorite`, {});
}
export function unfavoritePage(pageId: string): Promise<{ ok: boolean; favorite: boolean }> {
  return del(`/api/pages/${pageId}/favorite`);
}

/** Reversible note archiving (status normal <-> archived). */
export function archivePage(pageId: string): Promise<{ ok: boolean }> {
  return post(`/api/pages/${pageId}/archive`, {});
}
export function unarchivePage(pageId: string): Promise<{ ok: boolean }> {
  return post(`/api/pages/${pageId}/unarchive`, {});
}
/** Archived notes of one knowledge base, for the Archive Center. */
export function getArchivedPages(workspaceId: string): Promise<{ pages: ArchivedPage[] }> {
  return api(`/api/pages/archived?workspaceId=${workspaceId}`);
}
/** Pages that link to this page via [[title]]. */
export function getBacklinks(pageId: string): Promise<{ pages: ArchivedPage[] }> {
  return api(`/api/pages/${pageId}/backlinks`);
}
/** Recycle bin: soft-deleted pages (with their descendants) of a workspace. */
export function getDeletedPages(workspaceId: string): Promise<{ pages: ArchivedPage[] }> {
  return api(`/api/pages/deleted?workspaceId=${workspaceId}`);
}
export function restoreDeletedPage(pageId: string): Promise<{ ok: boolean }> {
  return post(`/api/pages/deleted/${pageId}/restore`, {});
}
export function purgeDeletedPage(pageId: string): Promise<{ ok: boolean }> {
  return post(`/api/pages/deleted/${pageId}/purge`, {});
}

/* -------------------------- unified recycle bin (soft delete) ------------ */
export type TrashEntityType = 'workspace' | 'space' | 'page' | 'task' | 'project';
export interface TrashItem {
  entityType: TrashEntityType;
  id: string;
  title: string;
  deletedAt: string;
  spaceId?: string | null;
}
/** All soft-deleted entities of a workspace, newest first. */
export function listTrash(workspaceId: string): Promise<{ items: TrashItem[] }> {
  return api(`/api/trash?${new URLSearchParams({ workspaceId })}`);
}
/** Restore one entity. workspaceId is always sent explicitly (never module state). */
export function restoreTrashItem(input: { entityType: TrashEntityType; id: string; workspaceId: string }): Promise<{
  ok: boolean; entityType: TrashEntityType; id: string;
}> {
  return post('/api/trash/restore', input);
}

/* ----------------------------------- Phase 6: closure / promotion --------- */

import type { ClosurePackage } from './types';

/** Generate + store a project closure package (archive wizard step). */
export function generateClosure(spaceId: string): Promise<{ ok: boolean; closure: ClosurePackage }> {
  return post(`/api/llm-wiki/projects/${spaceId}/closure`, {});
}

/** Fetch the stored closure package for a project. */
export function getClosure(spaceId: string): Promise<{ closure: ClosurePackage | null }> {
  return api(`/api/llm-wiki/projects/${spaceId}/closure`);
}

/** Confirm a recommended promotion — derive a Topic into the target Space. */
export function promoteClosureTopic(
  spaceId: string,
  topicId: string,
  targetSpaceId: string,
  newTitle?: string
): Promise<{ ok: boolean; topicId: string; operationId: string; topic: unknown }> {
  return post(`/api/llm-wiki/projects/${spaceId}/closure/promote`, { topicId, targetSpaceId, newTitle });
}

/** Archive the project Space (final step of the archive wizard). */
export function archiveProject(spaceId: string): Promise<{ space: unknown }> {
  return post(`/api/llm-wiki/projects/${spaceId}/archive`, {});
}

/** Derive (copy) a Topic into another Space; original history is preserved. */
export function deriveTopic(
  topicId: string,
  targetSpaceId: string,
  newTitle?: string
): Promise<{ ok: boolean; topicId: string; operationId: string; topic: unknown }> {
  return post(`/api/llm-wiki/topics/${topicId}/derive`, { targetSpaceId, newTitle });
}

/* ----------------------------------- tag / inbox helpers (Phase 4) -------- */

/** Persist the user-managed tag list on a page's AI profile. */
export function updatePageTags(pageId: string, tags: string[]): Promise<{ ok: boolean; tags: string[] }> {
  return api(`/api/pages/${pageId}/ai-profile`, { method: 'PATCH', body: JSON.stringify({ tags }) });
}

/** Dismiss a page from the LLM inbox (mark as not-to-be-processed). */
export function skipPageLlm(pageId: string): Promise<{ ok: boolean }> {
  return post(`/api/pages/${pageId}/skip-llm`, {});
}

/* ------------------------------- page ops (Phase 6) --------------------- */

/** A stored content version of a page (backend page_revisions table). */
export interface PageRevision {
  id: string;
  pageId: string;
  contentVersion: number;
  title: string;
  contentJson: unknown;
  textContent: string;
  createdById: string;
  createdAt: string;
}

export function listPageRevisions(pageId: string): Promise<{ revisions: PageRevision[] }> {
  return api(`/api/pages/${pageId}/revisions`);
}

export function restorePageRevision(
  pageId: string,
  revisionId: string,
  expectedContentVersion: number
): Promise<{ page: PageDetail }> {
  return post(`/api/pages/${pageId}/restore-revision`, { revisionId, expectedContentVersion });
}

/** Rename a page (lightweight — no content-version bump). */
export function renamePage(pageId: string, title: string): Promise<{ page: PageDetail }> {
  return put(`/api/pages/${pageId}`, { title });
}

/** Change a page's icon from the directory tree (same PUT channel as the editor). */
export function updatePageIcon(pageId: string, icon: string | null): Promise<{ page: PageDetail }> {
  return put(`/api/pages/${pageId}`, { icon });
}

/** Move / reorder a page. `spaceId` enables cross-space / cross-workspace moves. */
export function movePage(
  pageId: string,
  body: { parentPageId?: string | null; position?: number; spaceId?: string }
): Promise<{ page: PageDetail }> {
  return put(`/api/pages/${pageId}`, body);
}

/** Duplicate a page into a new page with the same content. */
export function copyPage(input: {
  spaceId: string;
  title: string;
  contentJson: unknown;
  textContent: string;
}): Promise<{ page: PageDetail }> {
  return post(`/api/pages`, input);
}

/* ------------------------------- settings (Phase G S1) ------------------ */
// User-level AI provider override. The API key is encrypted server-side and
// only a masked preview is ever returned to the client.

export interface AiConfigDTO {
  driver: string;
  // Chat / completion endpoint
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  completionModel: string;
  // Embedding endpoint — independent host + credentials
  embeddingBaseUrl: string;
  embeddingApiKeyMasked: string;
  embeddingHasApiKey: boolean;
  embeddingModel: string;
  embeddingDimension: number;
  personalOverrideEnabled: boolean;
}

export function getAiConfig(): Promise<{ config: AiConfigDTO | null }> {
  return get('/api/settings/ai-config');
}

export interface AiConfigTestResult {
  ok: boolean;
  /** True when the response came from a simulator, not the configured service. */
  simulated?: boolean;
  chat: { ok: boolean; latencyMs: number; error?: string };
  embedding: { ok: boolean; dimension?: number; latencyMs: number; error?: string };
}

/** Tests the *saved* config on the server; failures come back as JSON, never 500. */
export function testAiConfig(): Promise<AiConfigTestResult> {
  return post('/api/settings/ai-config/test', {});
}

export function saveAiConfig(input: {
  driver: string;
  baseUrl?: string;
  apiKey?: string;
  completionModel: string;
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingModel: string;
  embeddingDimension: number;
  personalOverrideEnabled: boolean;
}): Promise<{ ok: boolean }> {
  return put('/api/settings/ai-config', input);
}

export function getAppSettings(): Promise<{ hour: number }> {
  return get('/api/settings/app');
}

/* ------------------------------------------- Agent / MCP / CalDAV settings --- */
export const AGENT_SCOPES = [
  'kb:read', 'kb:write', 'tasks:read', 'tasks:write',
  'ai:claim', 'ai:submit', 'calendar:read', 'calendar:write'
] as const;

export type AgentPreferences = {
  aiExecutionMode: 'internal' | 'external';
  mcpEnabled: boolean;
  caldavEnabled: boolean;
  completion: {
    baseUrl: string; model: string;
    apiKeyMasked: string; hasApiKey: boolean;
  };
  embedding: {
    baseUrl: string; model: string; dimension: number;
    apiKeyMasked: string; hasApiKey: boolean;
  };
};

export type AgentToken = {
  id: string; name: string; workspace_id: string | null; scopes: string[];
  expires_at: string | null; last_used_at: string | null;
  revoked_at: string | null; created_at: string;
};

export function getAgentPreferences(): Promise<AgentPreferences> {
  return get('/api/agent/preferences');
}
export function saveAgentPreferences(input: {
  aiExecutionMode?: 'internal' | 'external';
  mcpEnabled?: boolean;
  caldavEnabled?: boolean;
  completion?: { baseUrl?: string; model?: string; apiKey?: string };
  embedding?: { baseUrl?: string; model?: string; dimension?: number; apiKey?: string };
}): Promise<AgentPreferences> {
  return put('/api/agent/preferences', input);
}
export function listAgentTokens(): Promise<{ tokens: AgentToken[] }> {
  return get('/api/agent/tokens');
}
export function createAgentToken(input: {
  name: string; scopes: string[]; workspaceId?: string | null; ttlDays?: number;
}): Promise<{ id: string; token: string; expiresAt: string | null; hint: string }> {
  return post('/api/agent/tokens', input);
}
export function revokeAgentToken(id: string): Promise<{ ok: boolean }> {
  return del(`/api/agent/tokens/${id}`);
}
export function getAgentConfig(): Promise<{
  workbuddy: { mcpServers: Record<string, unknown> };
  generic: { mcpServers: Record<string, unknown> };
}> {
  return get('/api/agent/config');
}

export function getAgentMode(): Promise<{
  mode: 'internal' | 'external'; enabled: boolean; paused: boolean; reason: string | null;
}> {
  return get('/api/agent/mode');
}

export function saveAppSettings(hour: number): Promise<{ ok: boolean; hour: number }> {
  return put('/api/settings/app', { hour });
}
