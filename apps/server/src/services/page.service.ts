import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { env } from '../env';
import { pageRevisions, pages } from '@zhipane/db';
import { extractTextFromProseMirrorJson, tokenizeChineseFriendly } from '../utils/text';
import { enqueueJob } from './job-runner';
import { pageProcessDedupeKey } from './wiki-idempotency';
import { getSpacePolicy } from './ai.service';
import * as repo from '../repositories/page.repository';
import { sanitizeProseMirrorDoc } from '../utils/text';

export type { LightPageRow } from '../repositories/page.repository';
export { listPagesLight } from '../repositories/page.repository';

export interface PageTreeNode {
  id: string;
  workspaceId: string;
  spaceId: string;
  parentPageId: string | null;
  position: number;
  title: string;
  status: string;
  llmProcessStatus: string;
  createdAt: string;
  updatedAt: string;
  hasChildren: boolean;
  children: PageTreeNode[];
}

export interface CreatePageInput {
  spaceId: string;
  parentPageId?: string | null;
  title: string;
  icon?: string | null;
  contentJson?: unknown;
  textContent?: string;
}

export type UpdateResult =
  | { ok: true; page: Record<string, unknown> }
  | { ok: false; reason: 'forbidden' | 'notfound' | 'conflict' | 'bad_parent' | 'version_required' | 'cross_space_moves_disabled' };

export type RestoreResult =
  | { ok: true; page: Record<string, unknown> }
  | { ok: false; reason: 'notfound' | 'conflict'; serverVersion?: number };

/** The transaction client and the root db share the query-builder surface. */
type Executor = any;

/** pgJSONB may reorder object keys; compare content structurally, not textually. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

class CASConflict extends Error {}
class PageMissing extends Error {}
class RevisionMissing extends Error {}
class VersionMismatch extends Error {
  constructor(readonly version: number) { super('Version conflict'); }
}

/**
 * Decide whether this body write must archive the previous body. The decision
 * is made by the server inside the page-locking transaction: an autosave only
 * archives the first change and then at most one change per interval, while
 * explicit overwrites and restores always archive. A version that is already
 * archived is never snapshotted twice.
 */
async function shouldArchiveRevision(
  tx: Executor,
  pageId: string,
  version: number,
  autosave: boolean,
  now: number
): Promise<boolean> {
  const archived = await tx
    .select({ id: pageRevisions.id })
    .from(pageRevisions)
    .where(and(eq(pageRevisions.pageId, pageId), eq(pageRevisions.contentVersion, version)))
    .limit(1);
  // The same predecessor is never archived twice (also enforced by a unique index).
  if (archived.length > 0) return false;
  if (!autosave) return true;
  const [latest] = await tx
    .select({ createdAt: pageRevisions.createdAt })
    .from(pageRevisions)
    .where(eq(pageRevisions.pageId, pageId))
    .orderBy(desc(pageRevisions.createdAt))
    .limit(1);
  // First body change of a page: always keep its predecessor.
  if (!latest) return true;
  if (env.REVISION_INTERVAL_MS === 0) return false;
  return now - new Date(latest.createdAt).getTime() >= env.REVISION_INTERVAL_MS;
}

export async function getSpaceOrNull(spaceId: string) {
  return repo.getSpaceById(spaceId);
}

export async function getParentPageOrNull(id: string) {
  return repo.getPageById(id);
}

export async function createPage(
  user: { id: string },
  input: CreatePageInput
): Promise<{ page: Record<string, unknown> }> {
  const space = await repo.getSpaceById(input.spaceId);
  if (!space) throw new Error('Space not found');

  // parentPageId, if provided, must belong to the SAME space.
  if (input.parentPageId) {
    const parent = await repo.getPageById(input.parentPageId);
    if (!parent || parent.spaceId !== space.id) {
      throw new Error('parentPageId does not belong to this space');
    }
  }

  const contentJson = sanitizeProseMirrorDoc(input.contentJson ?? { type: 'doc', content: [] });
  const textContent = input.textContent || extractTextFromProseMirrorJson(contentJson as object);
  const page = await repo.insertPage({
    workspaceId: space.workspaceId,
    spaceId: space.id,
    parentPageId: input.parentPageId ?? null,
    title: input.title,
    icon: input.icon ?? null,
    contentJson,
    textContent,
    ftsTokens: tokenizeChineseFriendly(`${input.title}\n${textContent}`),
    createdById: user.id,
    updatedById: user.id,
    llmProcessStatus: 'pending',
    llmDirtyReason: 'page_created'
  });

  const policy = await getSpacePolicy(space.id);
  if (policy !== 'disabled') {
    const queued = await enqueueJob({
      workspaceId: page.workspaceId,
      spaceId: page.spaceId,
      entityType: 'page',
      entityId: page.id,
      type: 'page.process_llm',
      runAfterSeconds: 30,
      sourceVersion: page.contentVersion,
      dedupeKey: pageProcessDedupeKey({
        workspaceId: page.workspaceId,
        spaceId: page.spaceId,
        title: page.title,
        textContent: page.textContent
      })
    });
    if (queued.reused) {
      await repo.setLlmStatus(page.id, 'processed');
      await db.update(pages).set({ llmProcessedAt: sql`now()` }).where(eq(pages.id, page.id));
    }
  } else {
    await repo.setLlmStatus(page.id, 'ignored');
  }

  return { page };
}

export async function updatePage(
  user: { id: string },
  pageId: string,
  input: {
    title?: string;
    contentJson?: unknown;
    textContent?: string;
    contentVersion?: number;
    autosave?: boolean;
    parentPageId?: string | null;
    position?: number;
    spaceId?: string;
    icon?: string | null;
  }
): Promise<UpdateResult> {
  const current = await repo.getPageDetail(pageId);
  if (!current) return { ok: false, reason: 'notfound' };

  // --- Icon-only edit -----------------------------------------------------
  // Changing a page icon must NOT bump contentVersion / reset the LLM state /
  // touch updatedAt: the page tree is ordered by (position, updatedAt), so a
  // full content update would reorder the tree and make the note "jump" in the
  // sidebar. Persist just the icon column and leave every other field alone.
  const iconOnly =
    input.icon !== undefined &&
    input.title === undefined &&
    input.contentJson === undefined &&
    input.textContent === undefined &&
    input.contentVersion === undefined &&
    input.parentPageId === undefined &&
    input.position === undefined &&
    input.spaceId === undefined;
  if (iconOnly) {
    const [updated] = await db
      .update(pages)
      .set({ icon: input.icon })
      .where(eq(pages.id, pageId))
      .returning();
    if (!updated) return { ok: false, reason: 'notfound' };
    return { ok: true, page: { ...current, icon: updated.icon } };
  }

  // --- Same-space move / reorder -------------------------------------------
  // Cross-space / cross-workspace moves are explicitly rejected at all entry
  // points: derivative data, attachments and references are not migrated.
  const wantsMove = input.parentPageId !== undefined || input.position !== undefined || input.spaceId !== undefined;
  if (wantsMove) {
    if (input.spaceId && input.spaceId !== current.spaceId) return { ok: false, reason: 'cross_space_moves_disabled' };
    const newParent = input.parentPageId !== undefined ? input.parentPageId : current.parentPageId;
    if (newParent === pageId) return { ok: false, reason: 'bad_parent' };
    if (newParent) {
      const parent = await repo.getPageById(newParent);
      if (!parent || parent.workspaceId !== current.workspaceId || parent.spaceId !== current.spaceId
        || parent.deletedAt || parent.status === 'deleted') {
        return { ok: false, reason: 'bad_parent' };
      }
      // Walk ancestors to reject self-reference and descendant cycles. Bound
      // the walk so legacy corrupt data can never hang the request.
      let cursor: string | null = newParent;
      const seen = new Set<string>();
      while (cursor && seen.size < 1000) {
        if (cursor === pageId) return { ok: false, reason: 'bad_parent' };
        if (seen.has(cursor)) return { ok: false, reason: 'bad_parent' };
        seen.add(cursor);
        const ancestor = await repo.getPageById(cursor);
        cursor = ancestor?.parentPageId ?? null;
      }
      if (cursor) return { ok: false, reason: 'bad_parent' };
    }
    await db.transaction(async (tx) => {
      await tx.update(pages).set({
        parentPageId: newParent,
        updatedById: user.id,
        updatedAt: sql`now()`
      }).where(eq(pages.id, pageId));

      if (input.position !== undefined) {
        // `position` is an insertion INDEX in the target sibling list.
        const siblings = await tx
          .select({ id: pages.id })
          .from(pages)
          .where(and(
            eq(pages.spaceId, current.spaceId),
            sql`parent_page_id IS NOT DISTINCT FROM ${newParent}`,
            eq(pages.status, 'normal'),
            sql`id != ${pageId}`
          ))
          .orderBy(pages.position, pages.createdAt, pages.id);
        const ids = siblings.map((s) => s.id);
        const idx = Math.max(0, Math.min(input.position, ids.length));
        ids.splice(idx, 0, pageId);
        for (let i = 0; i < ids.length; i++) {
          await tx.update(pages).set({ position: i }).where(eq(pages.id, ids[i]));
        }
      }
    });
    const updated = await repo.getPageDetail(pageId);
    return { ok: true, page: updated };
  }

  // A body write without an explicit version is the classic "old client
  // clobbers newer text" channel. Icons / moves / renames are lightweight
  // metadata and deliberately do not need a content version.
  const hasBody = input.contentJson !== undefined || input.textContent !== undefined;
  if (hasBody && input.contentVersion === undefined) {
    return { ok: false, reason: 'version_required' };
  }

  const nextContentJson = sanitizeProseMirrorDoc(input.contentJson ?? current.contentJson);
  const nextText = input.textContent ?? extractTextFromProseMirrorJson(nextContentJson as object);
  const bodyChanged =
    stableStringify(nextContentJson) !== stableStringify(current.contentJson) ||
    nextText !== current.textContent;
  const nextTitle = input.title ?? current.title;
  const titleChanged = nextTitle !== current.title;

  // No body change: no revision, no AI job, no version bump. A stale version
  // is still reported so the client can refresh instead of overwriting.
  if (!bodyChanged && input.contentVersion !== undefined && input.contentVersion !== current.contentVersion) {
    return { ok: false, reason: 'conflict' };
  }
  if (!bodyChanged) {
    if (!titleChanged && input.icon === undefined) return { ok: true, page: current };
    try {
      const updated = await db.transaction(async (tx) => {
        const [u] = await tx
          .update(pages)
          .set({
            title: nextTitle,
            icon: input.icon !== undefined ? input.icon : current.icon,
            ftsTokens: tokenizeChineseFriendly(`${nextTitle}\n${current.textContent}`),
            updatedById: user.id,
            updatedAt: sql`now()`
          })
          .where(and(
            eq(pages.id, pageId),
            input.contentVersion !== undefined ? eq(pages.contentVersion, input.contentVersion) : sql`true`
          ))
          .returning();
        if (!u) throw new CASConflict();
        return u;
      });
      return { ok: true, page: updated };
    } catch (err) {
      if (err instanceof CASConflict) return { ok: false, reason: 'conflict' };
      throw err;
    }
  }

  const policy = await getSpacePolicy(current.spaceId);
  const expectedVersion = input.contentVersion as number;
  const nextVersion = current.contentVersion + 1;

  try {
    const updated = await db.transaction(async (tx) => {
      // Lock the page row first so the archive decision and the CAS write see
      // the same version. Concurrent saves / restores serialise here.
      const [locked] = await tx
        .select()
        .from(pages)
        .where(eq(pages.id, pageId))
        .limit(1)
        .for('update');
      if (!locked) throw new PageMissing();
      if (locked.contentVersion !== expectedVersion) throw new CASConflict();

      const [u] = await tx
        .update(pages)
        .set({
          title: input.title ?? locked.title,
          icon: input.icon !== undefined ? input.icon : locked.icon,
          contentJson: nextContentJson,
          textContent: nextText,
          ftsTokens: tokenizeChineseFriendly(`${input.title ?? locked.title}\n${nextText}`),
          contentVersion: nextVersion,
          llmProcessStatus: policy === 'disabled' ? 'ignored' : 'pending',
          llmDirtyReason: 'page_updated',
          updatedById: user.id,
          updatedAt: sql`now()`
        })
        .where(and(eq(pages.id, pageId), eq(pages.contentVersion, expectedVersion)))
        .returning();
      if (!u) throw new CASConflict();

      if (await shouldArchiveRevision(tx, pageId, locked.contentVersion, !!input.autosave, Date.now())) {
        await repo.insertRevision(
          {
            pageId: locked.id,
            contentVersion: locked.contentVersion,
            title: locked.title,
            contentJson: locked.contentJson,
            textContent: locked.textContent,
            createdById: user.id
          },
          tx
        );
      }

      if (policy !== 'disabled') {
        const queued = await enqueueJob(
          {
            workspaceId: current.workspaceId,
            spaceId: current.spaceId,
            entityType: 'page',
            entityId: current.id,
            type: 'page.process_llm',
            runAfterSeconds: 45,
            sourceVersion: nextVersion,
            dedupeKey: pageProcessDedupeKey({
              workspaceId: current.workspaceId,
              spaceId: current.spaceId,
              title: u.title,
              textContent: u.textContent
            })
          },
          tx
        );
        if (queued.reused) {
          await tx.update(pages).set({
            llmProcessStatus: 'processed', llmProcessedAt: sql`now()`
          }).where(eq(pages.id, current.id));
        }
      }

      return u;
    });
    return { ok: true, page: updated };
  } catch (err) {
    if (err instanceof CASConflict) return { ok: false, reason: 'conflict' };
    if (err instanceof PageMissing) return { ok: false, reason: 'notfound' };
    throw err;
  }
}

export async function getPageTree(spaceId: string): Promise<PageTreeNode[]> {
  const flat = await repo.listPagesLight(spaceId);
  const byParent = new Map<string, PageTreeNode[]>();
  for (const p of flat) {
    const node = { ...p, children: [] } as PageTreeNode;
    const key = p.parentPageId ?? 'root';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key)!.push(node);
  }
  // Sibling order must be stable: `updatedAt` changes on every edit (title,
  // content, icon...), so using it as a tiebreaker made notes jump around in
  // the tree after any change. Only an explicit drag (position) may reorder.
  const stable = (a: PageTreeNode, b: PageTreeNode) =>
    a.position - b.position ||
    String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
    a.id.localeCompare(b.id);
  const build = (parentId: string): PageTreeNode[] =>
    (byParent.get(parentId) ?? [])
      .slice()
      .sort(stable)
      .map((n) => ({ ...n, children: build(n.id) }));
  return build('root');
}

export async function getPageDetail(pageId: string) {
  return repo.getPageDetail(pageId);
}

export async function deletePage(pageId: string): Promise<void> {
  // Soft-delete the whole subtree so children do not disappear from the tree
  // while remaining invisible in the Archive Center.
  await db.transaction(async (tx) => {
    const ids = await repo.collectTreeIds(pageId, tx);
    await repo.setPageStatus(ids, 'deleted', tx);
  });
}

export async function restoreDeletedPage(pageId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const ids = new Set([...await repo.collectTreeIds(pageId, tx), ...await repo.collectAncestorIds(pageId, tx)]);
    await repo.setPageStatus([...ids], 'normal', tx);
  });
}

export async function purgeDeletedPage(pageId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const ids = await repo.collectTreeIds(pageId, tx);
    await repo.purgePages(ids, tx);
  });
}

export async function listDeletedPages(workspaceId: string, userId: string) {
  return repo.listDeletedPages(workspaceId, userId);
}

export async function listRevisions(pageId: string) {
  return repo.listRevisions(pageId);
}

export async function restoreRevision(
  user: { id: string },
  pageId: string,
  revisionId: string,
  expectedContentVersion: number
): Promise<RestoreResult> {
  const current = await repo.getPageDetail(pageId);
  if (!current) return { ok: false, reason: 'notfound' };
  const policy = await getSpacePolicy(current.spaceId);

  try {
    const restored = await db.transaction(async (tx) => {
      // Locking the page serialises a restore against ordinary saves. The
      // version check, current-body archive and restore write are atomic: a
      // loser leaves no partial writes behind.
      const [locked] = await tx
        .select()
        .from(pages)
        .where(eq(pages.id, pageId))
        .limit(1)
        .for('update');
      if (!locked) throw new PageMissing();
      if (locked.contentVersion !== expectedContentVersion) {
        throw new VersionMismatch(locked.contentVersion);
      }
      const [rev] = await tx
        .select()
        .from(pageRevisions)
        .where(and(eq(pageRevisions.id, revisionId), eq(pageRevisions.pageId, pageId)))
        .limit(1);
      if (!rev) throw new RevisionMissing();

      const archived = await tx
        .select({ id: pageRevisions.id })
        .from(pageRevisions)
        .where(and(
          eq(pageRevisions.pageId, pageId),
          eq(pageRevisions.contentVersion, locked.contentVersion)
        ))
        .limit(1);
      if (archived.length === 0) {
        await repo.insertRevision(
          {
            pageId: locked.id,
            contentVersion: locked.contentVersion,
            title: locked.title,
            contentJson: locked.contentJson,
            textContent: locked.textContent,
            createdById: user.id
          },
          tx
        );
      }

      const nextVersion = locked.contentVersion + 1;
      const [u] = await tx
        .update(pages)
        .set({
          title: rev.title,
          contentJson: rev.contentJson,
          textContent: rev.textContent,
          ftsTokens: tokenizeChineseFriendly(`${rev.title}\n${rev.textContent}`),
          contentVersion: nextVersion,
          llmProcessStatus: policy === 'disabled' ? 'ignored' : 'pending',
          llmDirtyReason: 'revision_restored',
          updatedById: user.id,
          updatedAt: sql`now()`
        })
        .where(and(eq(pages.id, pageId), eq(pages.contentVersion, expectedContentVersion)))
        .returning();
      if (!u) throw new VersionMismatch(locked.contentVersion);

      if (policy !== 'disabled') {
        await enqueueJob(
          {
            workspaceId: current.workspaceId,
            spaceId: current.spaceId,
            entityType: 'page',
            entityId: current.id,
            type: 'page.process_llm',
            runAfterSeconds: 30,
            sourceVersion: nextVersion,
            dedupeKey: pageProcessDedupeKey({
              workspaceId: current.workspaceId,
              spaceId: current.spaceId,
              title: u.title,
              textContent: u.textContent
            })
          },
          tx
        );
      }
      return u;
    });
    return { ok: true, page: restored };
  } catch (err) {
    if (err instanceof VersionMismatch) return { ok: false, reason: 'conflict', serverVersion: err.version };
    if (err instanceof RevisionMissing || err instanceof PageMissing) return { ok: false, reason: 'notfound' };
    throw err;
  }
}
