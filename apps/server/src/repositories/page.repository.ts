import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { pageRevisions, pages, spaces } from '@zhipane/db';
import { sanitizeProseMirrorDoc } from '../utils/text';

/**
 * Repository layer for pages.
 *
 * Per AGENTS.md the backend is split into route -> service -> repository.
 * This module owns ALL direct database access for the `pages` entity.
 * Routes never write SQL for pages; services call these functions.
 *
 * IMPORTANT: list / tree queries intentionally select a *lightweight* column
 * subset that EXCLUDES `content_json` and `text_content`. Full page bodies
 * are only returned by `getPageDetail` (the Page Detail API). This keeps the
 * page tree and sidebar cheap even with 10k+ nodes.
 */

type Executor = any;

export interface LightPageRow {
  id: string;
  workspaceId: string;
  spaceId: string;
  parentPageId: string | null;
  position: number;
  title: string;
  icon: string | null;
  status: string;
  llmProcessStatus: string;
  createdAt: string;
  updatedAt: string;
  hasChildren: boolean;
}

const LIGHT_COLUMNS = {
  id: pages.id,
  workspaceId: pages.workspaceId,
  spaceId: pages.spaceId,
  parentPageId: pages.parentPageId,
  position: pages.position,
  title: pages.title,
  icon: pages.icon,
  status: pages.status,
  llmProcessStatus: pages.llmProcessStatus,
  createdAt: pages.createdAt,
  updatedAt: pages.updatedAt
} as const;

export async function getSpaceById(spaceId: string, exec: Executor = db) {
  const [sp] = await exec.select().from(spaces).where(and(
    eq(spaces.id, spaceId),
    isNull(spaces.deletedAt)
  )).limit(1);
  return sp ?? null;
}

export async function getPageById(id: string, exec: Executor = db) {
  const [p] = await exec.select().from(pages).where(and(
    eq(pages.id, id),
    isNull(pages.deletedAt),
    sql`${pages.status} <> 'deleted'`
  )).limit(1);
  return p ?? null;
}

export async function getPageDetail(id: string, exec: Executor = db) {
  const [p] = await exec.select().from(pages).where(and(
    eq(pages.id, id),
    isNull(pages.deletedAt),
    sql`${pages.status} <> 'deleted'`
  )).limit(1);
  if (!p) return null;
  // Defensive: legacy imported docs may contain empty text nodes that break
  // ProseMirror on the client. Sanitise at the single read boundary.
  return { ...p, contentJson: sanitizeProseMirrorDoc(p.contentJson) };
}

/** Lightweight list (NO contentJson / textContent) for a space, with `hasChildren`. */
export async function listPagesLight(spaceId: string, exec: Executor = db): Promise<LightPageRow[]> {
  const rows = await exec
    .select(LIGHT_COLUMNS)
    .from(pages)
    .where(and(eq(pages.spaceId, spaceId), eq(pages.status, 'normal'), isNull(pages.deletedAt)))
    // Stable sibling order: updatedAt shifts on every edit and would reorder
    // pages; only an explicit drag (position) may change the order.
    .orderBy(pages.position, pages.createdAt);
  if (rows.length === 0) return rows;
  const parents = new Set<string>();
  for (const r of rows) if (r.parentPageId) parents.add(r.parentPageId);
  return rows.map((r: LightPageRow) => ({ ...r, hasChildren: parents.has(r.id) }));
}

/** Deleted pages of one workspace, for the Archive Center's recycle bin. */
export async function listDeletedPages(workspaceId: string, userId: string) {
  const rows = await db.execute(sql`
    SELECT p.id, p.title, p.icon, p.space_id AS "spaceId", s.name AS "spaceName",
           p.parent_page_id AS "parentPageId", p.updated_at AS "updatedAt"
    FROM pages p
    JOIN spaces s ON s.id = p.space_id
    JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${userId}
    WHERE p.workspace_id = ${workspaceId}::uuid AND p.status = 'deleted' AND p.deleted_at IS NOT NULL
    ORDER BY p.updated_at DESC
  `);
  return rows.rows;
}

/** Self + all descendants, cycle-safe (parentPageId has no FK constraint). */
export async function collectTreeIds(rootId: string, exec: Executor = db): Promise<string[]> {
  const ids = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const current = queue.shift()!;
    const children = await exec.select({ id: pages.id }).from(pages).where(eq(pages.parentPageId, current));
    for (const c of children) {
      if (!ids.has(c.id)) { ids.add(c.id); queue.push(c.id); }
    }
  }
  return [...ids];
}

/** Walk up to the root so restoring a child never leaves it under a deleted parent. */
export async function collectAncestorIds(rootId: string, exec: Executor = db): Promise<string[]> {
  const ids: string[] = [];
  const seen = new Set<string>();
  let current: string | null = rootId;
  while (current && !seen.has(current)) {
    seen.add(current);
    ids.push(current);
    const rows: Array<{ parentPageId: string | null }> = await exec
      .select({ parentPageId: pages.parentPageId })
      .from(pages)
      .where(eq(pages.id, current))
      .limit(1);
    current = rows[0]?.parentPageId ?? null;
  }
  return ids;
}

export async function setPageStatus(ids: string[], status: string, exec: Executor = db) {
  if (ids.length === 0) return;
  await exec.update(pages).set({
    status,
    deletedAt: status === 'deleted' ? sql`now()` : null,
    updatedAt: sql`now()`
  }).where(inArray(pages.id, ids));
}

export async function purgePages(ids: string[], exec: Executor = db) {
  if (ids.length === 0) return;
  // Child rows in dependent tables cascade via FK; pages.parentPageId has no FK
  // so deleting the whole id set together handles the self-reference.
  await exec.delete(pages).where(inArray(pages.id, ids));
}

export async function insertPage(
  values: any,
  exec: Executor = db
): Promise<any> {
  const [p] = await exec.insert(pages).values(values).returning();
  return p;
}

export async function updatePageCAS(
  id: string,
  contentVersion: number,
  set: any,
  exec: Executor = db
) {
  const [u] = await exec
    .update(pages)
    .set(set)
    .where(and(eq(pages.id, id), eq(pages.contentVersion, contentVersion)))
    .returning();
  return u ?? null;
}

export async function insertRevision(values: any, exec: Executor = db) {
  await exec.insert(pageRevisions).values(values);
}

export async function setLlmStatus(id: string, status: string, exec: Executor = db) {
  await exec.update(pages).set({ llmProcessStatus: status, updatedAt: sql`now()` }).where(eq(pages.id, id));
}

export async function softDelete(id: string, exec: Executor = db) {
  await exec.update(pages).set({ status: 'deleted', updatedAt: sql`now()` }).where(eq(pages.id, id));
}

export async function listRevisions(pageId: string, exec: Executor = db) {
  return exec
    .select()
    .from(pageRevisions)
    .where(eq(pageRevisions.pageId, pageId))
    .orderBy(desc(pageRevisions.contentVersion));
}

export async function getRevisionById(id: string, exec: Executor = db) {
  const [r] = await exec.select().from(pageRevisions).where(eq(pageRevisions.id, id)).limit(1);
  return r ?? null;
}
