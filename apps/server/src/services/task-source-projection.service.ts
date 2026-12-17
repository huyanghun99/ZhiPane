import { listSourceStatuses, type SourceStatusRow } from '../repositories/task-source-projection.repository';

/**
 * Read-only completion projection for exports and public shares.
 * The stored note body is never written back, versioned or queued for AI.
 */

export interface ProjectionPage {
  id: string;
  title?: string;
  contentJson: unknown;
  [key: string]: unknown;
}

type DocNode = {
  type?: unknown;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  [key: string]: unknown;
};

export type SourceStatusMap = Map<string, Map<string, { status: string; deleted: boolean }>>;

export function buildSourceStatusMap(rows: SourceStatusRow[]): SourceStatusMap {
  const map: SourceStatusMap = new Map();
  for (const row of rows) {
    if (!row.pageId || !row.sourceBlockId) continue;
    const byAnchor = map.get(row.pageId) ?? new Map();
    byAnchor.set(row.sourceBlockId, { status: row.taskStatus, deleted: !!row.taskDeletedAt });
    map.set(row.pageId, byAnchor);
  }
  return map;
}

export function cloneContent<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneContent) as unknown as T;
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) out[key] = cloneContent(child);
  return out as T;
}

/**
 * Project every anchored todo against its own status. Deleted/missing links
 * keep the author's local `checked` snapshot; only live links override it.
 * Exported copies lose the internal anchor so the todo stands on its own.
 */
export function projectContentWithMap(
  contentJson: unknown,
  statuses: Map<string, { status: string; deleted: boolean }>,
  stripAnchors: boolean
): unknown {
  const clone = cloneContent(contentJson);
  const walk = (node: DocNode | null | undefined) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'taskItem' && node.attrs && typeof node.attrs.sourceBlockId === 'string') {
      const anchor = node.attrs.sourceBlockId;
      const status = statuses.get(anchor);
      if (status && !status.deleted) node.attrs.checked = status.status === 'done';
      if (stripAnchors) delete node.attrs.sourceBlockId;
    }
    if (Array.isArray(node.content)) node.content.forEach((child) => walk(child));
  };
  walk(clone as DocNode | null);
  return clone;
}

/** Convenience wrapper for one known anchor (used by focused projections). */
export function projectContentJson(
  contentJson: unknown,
  status: { status: string; deleted: boolean } | undefined,
  anchor: string,
  stripAnchors: boolean
): unknown {
  return projectContentWithMap(contentJson, status ? new Map([[anchor, status]]) : new Map(), stripAnchors);
}

/** Batch-project a permission-checked page collection with exactly one query. */
export async function projectPagesForReadonly(
  pages: ProjectionPage[],
  stripAnchors = true
): Promise<ProjectionPage[]> {
  if (!pages.length) return [];
  const rows = await listSourceStatuses(pages.map((p) => p.id));
  const statusMap = buildSourceStatusMap(rows);
  return pages.map((page) => {
    const clone = cloneContent(page);
    clone.contentJson = projectContentWithMap(page.contentJson, statusMap.get(page.id) ?? new Map(), stripAnchors);
    return clone;
  });
}
