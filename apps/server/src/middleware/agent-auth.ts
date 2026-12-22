import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { env } from '../env';
import { sha256 } from '../utils/crypto';
import { canViewWorkspace } from '../services/permission.service';
import type { AppEnv, SessionUser } from './auth';

/** Scopes are additive and workspace-bounded; never a blanket admin scope. */
export const AGENT_SCOPES = [
  'kb:read', 'kb:write',
  'tasks:read', 'tasks:write',
  'ai:claim', 'ai:submit',
  'calendar:read', 'calendar:write'
] as const;
export type AgentScope = typeof AGENT_SCOPES[number];

export interface AgentAuth {
  user: SessionUser;
  tokenId: string;
  scopes: string[];
  workspaceId: string | null;
}

export function generateAgentToken() { return `zp_${randomBytes(32).toString('hex')}`; }

type TokenRow = {
  id: string; user_id: string; workspace_id: string | null;
  scopes: string[]; expires_at: string | null; revoked_at: string | null;
  last_used_at: string | Date | null;
};

/** last_used_at is a usage hint, not an audit trail: one write per 5 minutes. */
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

async function hasActiveWorkspace(userId: string): Promise<boolean> {
  const res = await db.execute<{ ok: boolean }>(sql`
    SELECT 1 AS ok FROM workspace_members wm
    JOIN workspaces w ON w.id = wm.workspace_id
    WHERE wm.user_id = ${userId}::uuid AND w.deleted_at IS NULL LIMIT 1
  `);
  return (res as unknown as { rows: unknown[] }).rows.length > 0;
}

/**
 * Per-use authorization for a scoped token: binding must match the target,
 * and the owner must still be a member of an undeleted workspace. An unbound
 * token without a named target still needs at least one active membership.
 */
export async function assertAgentAccess(
  agent: Pick<AgentAuth, 'user' | 'workspaceId'>, target?: string | null
): Promise<boolean> {
  if (target && agent.workspaceId && agent.workspaceId !== target) return false;
  const workspaceId = agent.workspaceId ?? target;
  if (workspaceId) return canViewWorkspace(agent.user.id, workspaceId);
  return hasActiveWorkspace(agent.user.id);
}

/** Resolve a Bearer token against agent_tokens; null when missing/expired/revoked. */
export async function resolveAgentToken(raw: string | undefined): Promise<AgentAuth | null> {
  if (!raw) return null;
  const res = await db.execute<{ rows: TokenRow[] }>(sql`
    SELECT id, user_id, workspace_id, scopes, expires_at, revoked_at, last_used_at
    FROM agent_tokens
    WHERE token_hash = ${sha256(raw)}
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())
    LIMIT 1
  `);
  const row = (res as unknown as { rows: TokenRow[] }).rows?.[0];
  if (!row) return null;

  const ures = await db.execute<{ rows: Array<{ id: string; email: string; name: string; is_instance_owner: boolean }> }>(sql`
    SELECT id, email, name, is_instance_owner FROM users WHERE id = ${row.user_id}::uuid LIMIT 1
  `);
  const u = (ures as unknown as { rows: Array<{ id: string; email: string; name: string; is_instance_owner: boolean }> }).rows?.[0];
  if (!u) return null;
  // A token is inert after its owner is removed from (or the workspace is
  // deleted from) the binding. Binding is never a substitute for membership.
  if (row.workspace_id && !(await canViewWorkspace(u.id, row.workspace_id))) return null;
  if (!row.workspace_id && !(await hasActiveWorkspace(u.id))) return null;

  const lastUsed = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
  if (!Number.isFinite(lastUsed) || Date.now() - lastUsed >= LAST_USED_THROTTLE_MS) {
    await db.execute(sql`UPDATE agent_tokens SET last_used_at = now() WHERE id = ${row.id}::uuid`);
  }
  return {
    user: { id: u.id, email: u.email, name: u.name, isInstanceOwner: u.is_instance_owner },
    tokenId: row.id,
    scopes: row.scopes ?? [],
    workspaceId: row.workspace_id
  };
}

export async function createAgentToken(input: {
  userId: string; name: string; scopes: string[]; workspaceId: string | null; ttlDays?: number;
}): Promise<{ id: string; token: string; expiresAt: string | null }> {
  const token = generateAgentToken();
  const days = Math.min(input.ttlDays ?? env.AGENT_TOKEN_MAX_TTL_DAYS, env.AGENT_TOKEN_MAX_TTL_DAYS);
  // Drizzle expands an interpolated JS array into a row expression `($1, $2)`,
  // which PostgreSQL refuses to cast to text[] ("cannot cast type record to
  // text[]"). Pass an explicit Postgres array literal as ONE parameter instead
  // — same pattern as wiki.service.ts's aliasLiteral.
  const scopesLiteral = `{${input.scopes.map((s) => `"${s.replace(/"/g, '\\"')}"`).join(',')}}`;
  const res = await db.execute<{ rows: Array<{ id: string; expires_at: string | null }> }>(sql`
    INSERT INTO agent_tokens (user_id, workspace_id, name, token_hash, scopes, expires_at)
    VALUES (${input.userId}::uuid, ${input.workspaceId}::uuid, ${input.name}, ${sha256(token)},
            ${scopesLiteral}::text[], now() + make_interval(days => ${days}::int))
    RETURNING id, expires_at
  `);
  const row = (res as unknown as { rows: Array<{ id: string; expires_at: string | null }> }).rows[0];
  return { id: row.id, token, expiresAt: row.expires_at };
}

export async function listAgentTokens(userId: string) {
  const res = await db.execute(sql`
    SELECT id, name, workspace_id, scopes, expires_at, last_used_at, revoked_at, created_at
    FROM agent_tokens WHERE user_id = ${userId}::uuid
    ORDER BY created_at DESC
  `);
  return (res as unknown as { rows: unknown[] }).rows;
}

export async function revokeAgentToken(userId: string, id: string) {
  await db.execute(sql`
    UPDATE agent_tokens SET revoked_at = now()
    WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
  `);
}

/** Scope gate shared by MCP tools, agent API and CalDAV. */
export function requireScope(c: Context<AppEnv>, scope: AgentScope): boolean {
  const scopes = c.get('agentScopes');
  // Browser sessions are fully trusted (they already passed session auth).
  if (!scopes) return true;
  return scopes.includes(scope);
}

export function agentWorkspaceId(c: Context<AppEnv>): string | null {
  return c.get('agentWorkspaceId') ?? null;
}

/**
 * Agent Tokens are scoped credentials, not a replacement for a browser
 * session. They may only reach the agent-facing surfaces below, plus REST
 * routes that explicitly opt in via `declareAgentScopedRoute` (and therefore
 * call `requireScope` in their handler). Every ordinary front-end REST route
 * is closed to them by default — fail closed, not fail open.
 */
/**
 * Only agent-facing surfaces accept a scoped Agent Token. Token management,
 * instance preferences and the config snippet are browser-session-only:
 * letting a token reach them would allow a low-scope, workspace-bound token
 * to mint an unrestricted token or rewrite instance-wide AI credentials.
 */
const AGENT_SURFACES = ['/mcp', '/caldav'] as const;
const AGENT_REST_SURFACES = ['/api/agent/jobs', '/api/agent/reindex', '/api/agent/mode'] as const;
const agentScopedRoutes = new Set<string>();

/** Opt a REST route into Agent Token access. Pair with a `requireScope` check. */
export function declareAgentScopedRoute(method: string, path: string): void {
  agentScopedRoutes.add(`${method.toUpperCase()} ${path}`);
}

export function isAgentRouteAllowed(method: string, path: string): boolean {
  if ([...AGENT_SURFACES, ...AGENT_REST_SURFACES].some(
    (p) => path === p || path.startsWith(`${p}/`)
  )) return true;
  return agentScopedRoutes.has(`${method.toUpperCase()} ${path}`);
}

/** Workspace-binding check shared by the auth middleware and agent tools. */
export function workspaceMatchesBinding(bound: string | null | undefined, target: string | null | undefined): boolean {
  return !bound || !target || bound === target;
}

/** Redact obviously sensitive keys before writing an audit row. */
function redact(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const blocked = /token|password|apikey|api_key|secret|contentjson/i;
  for (const [k, v] of Object.entries(params ?? {})) {
    if (blocked.test(k)) { out[k] = '[redacted]'; continue; }
    if (typeof v === 'string' && v.length > 400) out[k] = v.slice(0, 400) + '…';
    else out[k] = v;
  }
  return out;
}

export async function audit(
  userId: string, tokenId: string | undefined, tool: string,
  params: Record<string, unknown>, status: 'ok' | 'error', error?: string
) {
  try {
    await db.execute(sql`
      INSERT INTO agent_audit_logs (token_id, user_id, tool, params, status, error)
      VALUES (${tokenId ?? null}::uuid, ${userId}::uuid, ${tool},
              ${JSON.stringify(redact(params))}::jsonb, ${status}, ${error ?? null})
    `);
  } catch { /* audit must never break the caller */ }
}

/** Retry-safe writes: same (key, token) returns the first stored result. */
export async function withIdempotency<T>(
  tokenId: string | undefined, key: string | undefined, fn: () => Promise<T>
): Promise<T> {
  if (!tokenId || !key) return fn();
  const existing = await db.execute(sql`
    SELECT result FROM agent_idempotency WHERE key = ${key} AND token_id = ${tokenId}::uuid LIMIT 1
  `);
  const row = (existing as unknown as { rows: Array<{ result: T }> }).rows?.[0];
  if (row) return row.result;
  const result = await fn();
  try {
    await db.execute(sql`
      INSERT INTO agent_idempotency (key, token_id, result) VALUES (${key}, ${tokenId}::uuid, ${JSON.stringify(result)}::jsonb)
      ON CONFLICT DO NOTHING
    `);
  } catch { /* best effort */ }
  return result;
}
