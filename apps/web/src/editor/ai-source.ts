import type { Editor } from '@tiptap/react';
import type { AiTransformSource } from '@zhipane/shared';
import { extractText, type PMNode } from './prosemirror';

/** Bounded neighbouring text: reference only, never part of the replacement. */
export const LOCAL_CONTEXT_CHARS = 600;
export const CURSOR_CONTEXT_CHARS = 1400;
export const AFTER_CONTEXT_CHARS = 200;

export function headingPathAt(editor: Editor, pos: number): string[] {
  const size = editor.state.doc.content.size;
  const $pos = editor.state.doc.resolve(Math.min(Math.max(pos, 0), size));
  const headings: Array<{ level: number; text: string }> = [];
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === 'heading') {
      headings.unshift({ level: Number(node.attrs.level ?? 1) || 1, text: node.textContent.trim() });
    }
  }
  return headings.map((h) => h.text).filter(Boolean);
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

/** Slash-command text is UI syntax: remove a trailing "/token" before sending. */
function stripSlashCommand(text: string): string {
  return text.replace(/\/[^\s/]*[ \t]*$/u, '').replace(/[ \t]+$/u, '').trim();
}

/** Cursor continuation reads a bounded local window, never the whole page. */
export function cursorSource(editor: Editor, pos: number): AiTransformSource {
  const size = editor.state.doc.content.size;
  const at = Math.min(Math.max(pos, 0), size);
  const $pos = editor.state.doc.resolve(at);
  const currentParagraph = ['paragraph', 'heading', 'listItem', 'blockquote'].includes($pos.parent.type.name)
    ? $pos.parent.textContent.trim()
    : '';
  const rawBefore = editor.state.doc.textBetween(0, at, '\n', ' ').trim();
  const before = stripSlashCommand(rawBefore) || currentParagraph;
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
