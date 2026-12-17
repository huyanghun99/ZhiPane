import type { PMNode } from './prosemirror';

/** Attribute name used in ProseMirror JSON. */
export const SOURCE_BLOCK_ID_ATTR = 'sourceBlockId';
/** Attribute name used in serialized HTML. */
export const SOURCE_BLOCK_ID_HTML_ATTR = 'data-source-block-id';

/** Generate an anchor only when the user explicitly converts a todo. */
export function createSourceBlockId(): string {
  const cryptoRef = globalThis.crypto as Crypto | undefined;
  if (cryptoRef?.randomUUID) return cryptoRef.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function getSourceBlockId(node: PMNode | null | undefined): string | null {
  const value = node?.attrs?.[SOURCE_BLOCK_ID_ATTR];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Depth-first search including nested task lists. Returns the first match.
 */
export function findTaskItemBySourceId(doc: PMNode | null | undefined, sourceBlockId: string): PMNode | null {
  if (!sourceBlockId || !doc) return null;
  const walk = (node: PMNode): PMNode | null => {
    if (node.type === 'taskItem' && getSourceBlockId(node) === sourceBlockId) return node;
    for (const child of node.content ?? []) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  return walk(doc);
}

/** All anchor values present in the document, in document order. */
export function collectSourceBlockIds(doc: PMNode | null | undefined): string[] {
  const out: string[] = [];
  const walk = (node: PMNode) => {
    if (node.type === 'taskItem') {
      const id = getSourceBlockId(node);
      if (id) out.push(id);
    }
    for (const child of node.content ?? []) walk(child);
  };
  if (doc) walk(doc);
  return out;
}

/** Anchors used by more than one taskItem (invalid for creation). */
export function findDuplicateSourceIds(doc: PMNode | null | undefined): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of collectSourceBlockIds(doc)) {
    if (seen.has(id)) duplicates.add(id);
    else seen.add(id);
  }
  return [...duplicates];
}

/**
 * A copied row must not silently bind to the original task. Callers show a
 * "re-establish identity" hint when this is false instead of creating/linking.
 */
export function isSourceIdUnique(doc: PMNode | null | undefined, sourceBlockId: string): boolean {
  if (!sourceBlockId) return false;
  return collectSourceBlockIds(doc).filter((id) => id === sourceBlockId).length === 1;
}

function inlineText(node: PMNode): string {
  if (typeof node.text === 'string') return node.text;
  const parts: string[] = [];
  for (const child of node.content ?? []) {
    if (child.type === 'taskList' || child.type === 'taskItem') continue;
    const text = inlineText(child);
    if (text) parts.push(text);
  }
  return parts.join('');
}

/**
 * Read only the todo's own text. Nested task lists are excluded so a parent
 * task title never becomes a concatenation of its subtasks.
 */
export function getDirectTaskText(node: PMNode | null | undefined): string {
  if (!node || node.type !== 'taskItem') return '';
  const chunks: string[] = [];
  for (const child of node.content ?? []) {
    if (child.type === 'taskList' || child.type === 'taskItem') continue;
    const text = inlineText(child);
    if (text) chunks.push(text);
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Pure deep clone that strips source anchors from every taskItem in a copied
 * node (block copy, paste, or whole-note copy). No mutation of the input.
 */
export function clearCopiedTaskAnchors<T extends PMNode>(node: T): T {
  const clone = (n: PMNode): PMNode => {
    const out: PMNode = { ...n };
    if (n.attrs) {
      const attrs = { ...n.attrs };
      if (n.type === 'taskItem') attrs[SOURCE_BLOCK_ID_ATTR] = null;
      out.attrs = attrs;
    }
    if (Array.isArray(n.content)) out.content = n.content.map(clone);
    if (Array.isArray(n.marks)) out.marks = n.marks.map((m) => ({ ...m, ...(m.attrs ? { attrs: { ...m.attrs } } : {}) }));
    return out;
  };
  return clone(node) as T;
}
