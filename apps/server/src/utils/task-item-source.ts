/**
 * Pure parsing helpers for "create a task from a note todo". No DB access.
 * The page content is the authoritative saved snapshot; anchors are stored on
 * `taskItem` attrs as `sourceBlockId`.
 */

export type TaskItemSourceErrorCode =
  | 'invalid_input'
  | 'source_not_found'
  | 'duplicate_anchor'
  | 'invalid_title';

export class TaskItemSourceError extends Error {
  constructor(public code: TaskItemSourceErrorCode, message: string) {
    super(message);
    this.name = 'TaskItemSourceError';
  }
}

export interface SourceTaskItem {
  sourceBlockId: string;
  title: string;
  checked: boolean;
}

type DocNode = {
  type?: unknown;
  text?: unknown;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TASK_TITLE = 500;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function isNode(value: unknown): value is DocNode {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function directText(node: DocNode): string {
  const inline = (n: DocNode): string => {
    if (typeof n.text === 'string') return n.text;
    const parts: string[] = [];
    for (const child of n.content ?? []) {
      if (child.type === 'taskList' || child.type === 'taskItem') continue;
      const text = inline(child);
      if (text) parts.push(text);
    }
    return parts.join('');
  };
  const chunks: string[] = [];
  for (const child of node.content ?? []) {
    if (child.type === 'taskList' || child.type === 'taskItem') continue;
    const text = inline(child);
    if (text) chunks.push(text);
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Locate the single todo carrying `sourceBlockId` in a saved page body and
 * derive its task fields. Nested todos are deliberately excluded from title.
 */
export function parseTaskItemSource(contentJson: unknown, sourceBlockId: unknown): SourceTaskItem {
  if (!isUuid(sourceBlockId)) {
    throw new TaskItemSourceError('invalid_input', 'sourceBlockId must be a UUID');
  }
  const anchor = sourceBlockId.trim();
  if (!isNode(contentJson) || contentJson.type !== 'doc' || !Array.isArray(contentJson.content)) {
    throw new TaskItemSourceError('invalid_input', 'page content must be a ProseMirror doc');
  }

  const found: DocNode[] = [];
  const walk = (node: DocNode) => {
    if (node.type === 'taskItem' && node.attrs?.sourceBlockId === anchor) found.push(node);
    for (const child of node.content ?? []) if (isNode(child)) walk(child);
  };
  walk(contentJson);

  if (found.length === 0) throw new TaskItemSourceError('source_not_found', 'source todo not found in saved page');
  if (found.length > 1) throw new TaskItemSourceError('duplicate_anchor', 'source anchor appears more than once');

  const title = directText(found[0]);
  if (!title) throw new TaskItemSourceError('invalid_title', 'todo title must not be empty');
  if (title.length > MAX_TASK_TITLE) {
    throw new TaskItemSourceError('invalid_title', `todo title must not exceed ${MAX_TASK_TITLE} characters`);
  }
  return {
    sourceBlockId: anchor,
    title,
    checked: found[0].attrs?.checked === true
  };
}
