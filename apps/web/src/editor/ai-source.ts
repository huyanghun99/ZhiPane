import type { Editor } from '@tiptap/react';
import type { AiTransformSource } from '@zhipane/shared';
import { extractText, type PMNode } from './prosemirror';

/** Bounded neighbouring text: reference only, never part of the replacement. */
export const LOCAL_CONTEXT_CHARS = 600;
export const CURSOR_CONTEXT_CHARS = 1400;
export const AFTER_CONTEXT_CHARS = 200;

/**
 * Headings are siblings of the current block, not its ancestors. Walk the
 * document's top-level blocks up to `pos` and keep the nearest heading stack
 * (h1 > h2 > h3), discarding headings superseded by an equal/deeper level.
 */
export function headingPathAt(editor: Editor, pos: number): string[] {
  const doc = editor.state.doc;
  if (typeof (doc as unknown as { childCount?: number }).childCount !== 'number') return [];
  const size = doc.content.size;
  const at = Math.min(Math.max(pos, 0), size);
  let start = 0;
  let target = -1;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (at <= start + child.nodeSize) { target = i; break; }
    start += child.nodeSize;
  }
  if (target < 0) target = Math.max(0, doc.childCount - 1);
  const stack: Array<{ level: number; text: string }> = [];
  for (let i = 0; i <= target; i++) {
    const node = doc.child(i);
    if (node.type.name !== 'heading') continue;
    const level = Number(node.attrs.level ?? 1) || 1;
    const text = node.textContent.trim();
    if (!text) continue;
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text });
  }
  return stack.map((h) => h.text);
}

export function selectionSource(editor: Editor, text: string, from: number, to: number): AiTransformSource {
  const size = editor.state.doc.content.size;
  const before = editor.state.doc.textBetween(Math.max(0, from - LOCAL_CONTEXT_CHARS), from, '\n', ' ').trim();
  const after = editor.state.doc.textBetween(to, Math.min(size, to + LOCAL_CONTEXT_CHARS), '\n', ' ').trim();
  return {
    type: 'selection',
    text,
    context: {
      headingPath: headingPathAt(editor, from),
      ...(before ? { before } : {}),
      ...(after ? { after } : {})
    }
  };
}

const SLASH_COMMAND_RE = /\/(?:总结|续写|润色|翻译|解释|summarize|continue|polish|translate|explain)[ \t]*$/u;

/**
 * Slash-command text is UI syntax: remove a trailing "/token" before sending.
 * Only known editor commands are stripped, so URL/path fragments such as
 * `https://example.com//` are never truncated.
 */
function stripSlashCommand(text: string): string {
  return text
    .replace(SLASH_COMMAND_RE, '')
    .replace(/[ \t]+$/u, '')
    .trim();
}

/** Cursor continuation reads a bounded local window, never the whole page. */
export function cursorSource(editor: Editor, pos: number): AiTransformSource {
  const size = editor.state.doc.content.size;
  const at = Math.min(Math.max(pos, 0), size);
  const $pos = editor.state.doc.resolve(at);
  // Only text strictly before the cursor may feed `before`. The parent block's
  // textContent includes the cursor-after text and must never leak into it.
  const parentBefore = typeof $pos.start === 'function'
    ? $pos.parent.textBetween(0, Math.max(0, at - $pos.start()), '\n', ' ')
    : '';
  const rawBefore = editor.state.doc.textBetween(0, at, '\n', ' ').trim();
  const before = stripSlashCommand(rawBefore) || stripSlashCommand(parentBefore.trim());
  const after = editor.state.doc.textBetween(at, Math.min(size, at + AFTER_CONTEXT_CHARS), '\n', ' ').trim();
  return {
    type: 'cursor',
    before: before.slice(-CURSOR_CONTEXT_CHARS),
    ...(after ? { after } : {}),
    headingPath: headingPathAt(editor, at)
  };
}

const KEEP_ATTRS = new Set(['level', 'alt', 'title', 'latex', 'code', 'fileName', 'colspan', 'rowspan']);

/** Only textual structure is uploaded: no attachment binaries or Base64 images. */
export function minimalSnapshotDoc(doc: PMNode): PMNode {
  function visit(node: PMNode): PMNode | null {
    if (!node || typeof node !== 'object') return null;
    if (typeof node.text === 'string' && !node.text) return null;
    const out: PMNode = {};
    if (typeof node.type === 'string') out.type = node.type;
    if (typeof node.text === 'string') out.text = node.text;
    if (node.attrs) {
      const attrs: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node.attrs)) {
        if (!KEEP_ATTRS.has(key)) continue;
        if (typeof value === 'string' && (value.length > 4000 || /^data:/i.test(value))) continue;
        attrs[key] = value;
      }
      if (Object.keys(attrs).length) out.attrs = attrs;
    }
    if (Array.isArray(node.content)) {
      const content = node.content.map(visit).filter((n): n is PMNode => !!n);
      if (content.length) out.content = content;
    }
    return out.type || out.text ? out : null;
  }
  return visit(doc) ?? { type: 'doc', content: [] };
}

export function snapshotText(doc: PMNode): string {
  return extractText(doc).trim();
}

/** AI output is always inserted as plain text nodes, never parsed as HTML. */
export function textToInline(text: string): PMNode[] {
  const nodes: PMNode[] = [];
  text.split('\n').forEach((line, index) => {
    if (index > 0) nodes.push({ type: 'hardBreak' });
    if (line) nodes.push({ type: 'text', text: line });
  });
  return nodes;
}

export function textToParagraphs(text: string): PMNode[] {
  return text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => ({ type: 'paragraph', content: textToInline(block) }));
}

/** Single-line replacements stay inline; multi-paragraph results become blocks. */
export function plainTextContent(text: string): PMNode[] {
  return /\n{2,}/.test(text) ? textToParagraphs(text) : textToInline(text);
}

/** Hint only; the server recomputes a canonical hash and never trusts this. */
export function clientHashHint(doc: PMNode): string {
  const json = JSON.stringify(minimalSnapshotDoc(doc));
  let hash = 2166136261;
  for (let i = 0; i < json.length; i++) {
    hash ^= json.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}
