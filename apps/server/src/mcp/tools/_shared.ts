import type { Context } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import { hybridSearch } from '../../services/search.service';
import { CONTENT_TOO_LARGE_MESSAGE, contentJsonTooLarge } from '../../services/page-limits';
import { canViewWorkspace, canViewSpace, canViewPage } from '../../services/permission.service';
import { getPrimaryWorkspaceId } from '../../services/task-write.service';
import type { AppEnv, SessionUser } from '../../middleware/auth';
import type { AgentScope } from '../../middleware/agent-auth';
import type { AgentActor } from '../../services/external-ai-jobs.service';
import type { TaskPageRelation } from '../../services/task-link.service';

export type McpContext = Context<AppEnv>;

export interface ToolDef {
  name: string;
  description: string;
  scope: AgentScope;
  inputSchema: Record<string, unknown>;
  run: (c: McpContext, args: Record<string, unknown>) => Promise<unknown>;
}

/** Look up an internal (non-advertised) tool for a consolidated public tool. */
export function delegate(tools: ToolDef[], name: string): ToolDef {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Internal tool missing: ${name}`);
  return tool;
}

export async function rows<T = Record<string, unknown>>(q: SQL): Promise<T[]> {
  const r = await db.execute(q) as unknown as { rows: T[] };
  return r.rows ?? [];
}

export function user(c: McpContext): SessionUser { return c.get('user'); }

/**
 * Enforce the token's workspace binding AND the current membership check.
 * A valid binding never replaces the live workspace/space membership check.
 */
export async function assertWorkspace(c: McpContext, workspaceId: string) {
  const bound = c.get('agentWorkspaceId');
  if (bound && bound !== workspaceId) throw new Error('Token is not allowed to access this workspace');
  if (!(await canViewWorkspace(user(c).id, workspaceId))) {
    throw new Error('Forbidden: no access to this workspace');
  }
}

export async function workspaceOfSpace(c: McpContext, spaceId: string): Promise<string> {
  const r = await rows<{ workspace_id: string }>(sql`SELECT workspace_id FROM spaces WHERE id = ${spaceId}::uuid LIMIT 1`);
  if (!r[0]) throw new Error('Space not found');
  await assertWorkspace(c, r[0].workspace_id);
  return r[0].workspace_id;
}

export async function workspaceOfPage(c: McpContext, pageId: string): Promise<string> {
  const r = await rows<{ workspace_id: string }>(sql`SELECT workspace_id FROM pages WHERE id = ${pageId}::uuid LIMIT 1`);
  if (!r[0]) throw new Error('Page not found');
  await assertWorkspace(c, r[0].workspace_id);
  return r[0].workspace_id;
}

export function assertContentSize(v: unknown) {
  if (contentJsonTooLarge(v)) throw new Error(CONTENT_TOO_LARGE_MESSAGE);
}

export function aiActor(c: McpContext): AgentActor {
  return {
    userId: user(c).id,
    tokenId: c.get('agentTokenId') ?? null,
    workspaceId: c.get('agentWorkspaceId') ?? null
  };
}

export function scopeOf(c: McpContext, scope: AgentScope) {
  const scopes = c.get('agentScopes');
  if (scopes && !scopes.includes(scope)) throw new Error(`Token lacks scope ${scope}`);
}

// ---------------------------------------------------------------- schemas
export const obj = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}) });
export const str = (description: string) => ({ type: 'string', description });
export const num = (description: string) => ({ type: 'number', description });
export const idem = { idempotencyKey: str('Optional retry key; repeated calls return the first result') };

export const S = {
  id: z.string().uuid().describe('uuid'),
  text: z.string().min(1).max(500),
  optionalId: z.string().uuid().optional(),
  idempotency: z.string().max(120).optional(),
};
export const searchArgs = z.object({
  workspaceId: S.id.optional(),
  spaceId: S.optionalId,
  pageId: S.optionalId,
  query: z.string().min(1).max(1000),
  limit: z.number().int().min(1).max(50).optional(),
  intent: z.enum(['current', 'historical']).optional()
});
export const SEARCH_PROPERTIES = {
  workspaceId: str('可选，限定知识库；Token 绑定时以 Token 为准'),
  spaceId: str('可选，限定空间 uuid'),
  pageId: str('可选，限定单篇笔记 uuid'),
  query: str('检索问题或关键词，1-1000 字'),
  limit: num('最多返回条数，默认 10，最多 50'),
  intent: { type: 'string', enum: ['current', 'historical'], description: '意图：current 偏向现行知识，historical 提升归档内容权重' }
};

/** Effective workspace for task tools: token binding > explicit arg > first membership. */
export async function taskWorkspace(c: McpContext, explicit?: string): Promise<string> {
  const bound = c.get('agentWorkspaceId');
  if (bound) {
    if (explicit && explicit !== bound) throw new Error('Token is not allowed to access this workspace');
    await assertWorkspace(c, bound);
    return bound;
  }
  if (explicit) { await assertWorkspace(c, explicit); return explicit; }
  const primary = await getPrimaryWorkspaceId(user(c).id);
  await assertWorkspace(c, primary);
  return primary;
}

const TASK_PAGE_RELATIONS = ['source', 'reference', 'output'] as const;

/** Narrow the free-form MCP argument to the service's typed relation union. */
export function toTaskPageRelation(value: string): TaskPageRelation {
  const relation = value.trim().toLowerCase() as TaskPageRelation;
  if (!TASK_PAGE_RELATIONS.includes(relation)) {
    throw new Error(`relationType must be one of: ${TASK_PAGE_RELATIONS.join(', ')}`);
  }
  return relation;
}

export type SearchArgs = {
  workspaceId?: string;
  spaceId?: string;
  pageId?: string;
  query: string;
  limit?: number;
  intent?: 'current' | 'historical';
};

export async function searchWorkspace(c: McpContext, args: SearchArgs): Promise<string> {
  const workspaceId = await taskWorkspace(c, args.workspaceId);
  if (args.spaceId) {
    const found = await rows<{ workspace_id: string }>(sql`
      SELECT workspace_id FROM spaces WHERE id = ${args.spaceId}::uuid LIMIT 1
    `);
    if (!found[0] || found[0].workspace_id !== workspaceId) throw new Error('Space not found');
    if (!(await canViewSpace(user(c).id, args.spaceId))) throw new Error('Forbidden');
  }
  if (args.pageId) {
    const found = await rows<{ workspace_id: string }>(sql`
      SELECT workspace_id FROM pages WHERE id = ${args.pageId}::uuid LIMIT 1
    `);
    if (!found[0] || found[0].workspace_id !== workspaceId) throw new Error('Page not found');
    if (!(await canViewPage(user(c).id, args.pageId))) throw new Error('Forbidden');
  }
  return workspaceId;
}

export async function runSearch(c: McpContext, args: SearchArgs, mode: 'keyword' | 'vector' | 'hybrid') {
  const workspaceId = await searchWorkspace(c, args);
  return {
    results: await hybridSearch({
      userId: user(c).id,
      workspaceId,
      spaceId: args.spaceId,
      query: args.query,
      limit: args.limit ?? 10,
      mode,
      intent: args.intent ?? 'current',
      pageId: args.pageId
    })
  };
}

export async function taskGuard(c: McpContext, taskId: string): Promise<string> {
  const r = await rows<{ workspace_id: string }>(sql`SELECT workspace_id FROM tasks WHERE id=${taskId}::uuid LIMIT 1`);
  if (!r[0]) throw new Error('Task not found');
  await assertWorkspace(c, r[0].workspace_id);
  return r[0].workspace_id;
}
