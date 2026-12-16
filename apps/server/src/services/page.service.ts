import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import {
  documentChunks, knowledgeClaims, pageAiProfiles, pageKnowledgeMaps,
  pages, topicCandidates
} from '@zhipane/db';
import { extractTextFromProseMirrorJson, tokenizeChineseFriendly } from '../utils/text';
import { enqueueJob } from './job-runner';
import { pageProcessDedupeKey } from './wiki-idempotency';
import { getSpacePolicy } from './ai.service';
import { canEditSpace } from './permission.service';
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
  | { ok: false; reason: 'forbidden' | 'notfound' | 'conflict' | 'bad_parent' };

class CASConflict extends Error {}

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

  // --- Move / reorder (Phase 6 + cross-space) ------------------------------
  // Still lightweight: no contentVersion bump and no LLM re-enqueue. The target
  // workspace is derived from the target space, never accepted from the client.
  const wantsMove = input.parentPageId !== undefined || input.position !== undefined || input.spaceId !== undefined;
  if (wantsMove) {
    const targetSpaceId = input.spaceId ?? current.spaceId;
    const targetSpace = await repo.getSpaceById(targetSpaceId);
    if (!targetSpace) return { ok: false, reason: 'notfound' };
    if (targetSpace.id !== current.spaceId && !(await canEditSpace(user.id, targetSpace.id))) {
      return { ok: false, reason: 'forbidden' };
    }
    const newParent = input.parentPageId !== undefined ? input.parentPageId : current.parentPageId;
    if (newParent) {
      const parent = await repo.getPageById(newParent);
      if (!parent || parent.spaceId !== targetSpace.id) return { ok: false, reason: 'bad_parent' };
    }
    await db.transaction(async (tx) => {
      await tx.update(pages).set({
        parentPageId: newParent,
        spaceId: targetSpace.id,
        workspaceId: targetSpace.workspaceId,
        updatedById: user.id,
        updatedAt: sql`now()`
      }).where(eq(pages.id, pageId));

      // Keep page-scoped derivatives in the same space so search, RAG and AI
      // profiles do not leak across spaces after the move.
      for (const table of [documentChunks, pageAiProfiles, pageKnowledgeMaps, knowledgeClaims, topicCandidates]) {
        await tx.update(table).set({
          workspaceId: targetSpace.workspaceId,
          spaceId: targetSpace.id
        }).where(eq(table.pageId, pageId));
      }

      if (input.position !== undefined) {
        // `position` is an insertion INDEX in the target sibling list.
        const siblings = await tx
          .select({ id: pages.id })
          .from(pages)
          .where(and(
            eq(pages.spaceId, targetSpace.id),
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

  const policy = await getSpacePolicy(current.spaceId);
  const nextContentJson = sanitizeProseMirrorDoc(input.contentJson ?? current.contentJson);
  const nextText = input.textContent ?? extractTextFromProseMirrorJson(nextContentJson as object);
  const nextVersion = current.contentVersion + 1;

  try {
    const updated = await db.transaction(async (tx) => {
      const [u] = await tx
        .update(pages)
        .set({
          title: input.title ?? current.title,
          icon: input.icon !== undefined ? input.icon : current.icon,
          contentJson: nextContentJson,
          textContent: nextText,
          ftsTokens: tokenizeChineseFriendly(`${input.title ?? current.title}\n${nextText}`),
          contentVersion: nextVersion,
          llmProcessStatus: policy === 'disabled' ? 'ignored' : 'pending',
          llmDirtyReason: 'page_updated',
          updatedById: user.id,
          updatedAt: sql`now()`
        })
        .where(and(eq(pages.id, pageId), eq(pages.contentVersion, input.contentVersion ?? current.contentVersion)))
        .returning();
      if (!u) throw new CASConflict();

      if (!input.autosave) {
        await repo.insertRevision(
          {
            pageId: current.id,
            contentVersion: current.contentVersion,
            title: current.title,
            contentJson: current.contentJson,
            textContent: current.textContent,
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
  revisionId: string
): Promise<{ page: Record<string, unknown> } | { ok: false; reason: string }> {
  const rev = await repo.getRevisionById(revisionId);
  if (!rev || rev.pageId !== pageId) return { ok: false, reason: 'notfound' };
  const current = await repo.getPageDetail(pageId);
  if (!current) return { ok: false, reason: 'notfound' };

  await repo.insertRevision({
    pageId: current.id,
    contentVersion: current.contentVersion,
    title: current.title,
    contentJson: current.contentJson,
    textContent: current.textContent,
    createdById: user.id
  });
  await db
    .update(pages)
    .set({
      title: rev.title,
      contentJson: rev.contentJson,
      textContent: rev.textContent,
      ftsTokens: tokenizeChineseFriendly(`${rev.title}\n${rev.textContent}`),
      contentVersion: current.contentVersion + 1,
      llmProcessStatus: 'pending',
      llmDirtyReason: 'revision_restored',
      updatedById: user.id,
      updatedAt: sql`now()`
    })
    .where(eq(pages.id, pageId));
  await enqueueJob({
    workspaceId: current.workspaceId,
    spaceId: current.spaceId,
    entityType: 'page',
    entityId: current.id,
    type: 'page.process_llm',
    runAfterSeconds: 30
  });
  // Return the *restored* row, not the pre-restore snapshot: the REST and MCP
  // callers must see the same entity that is now persisted (title/contentJson/
  // contentVersion all changed above).
  const restored = await repo.getPageDetail(pageId);
  return { page: restored ?? current };
}
