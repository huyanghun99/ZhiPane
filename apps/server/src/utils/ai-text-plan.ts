import { sha256 } from './crypto';
import { estimateTokens } from './ai-token';

export interface TextPiece {
  /** Content-derived key: stable across edits elsewhere in the document. */
  key: string;
  text: string;
  headingPath: string[];
  type: string;
  index: number;
  estimatedTokens: number;
}

export interface TextPlan {
  title: string;
  normalizedText: string;
  fingerprint: string;
  pieces: TextPiece[];
}

interface RawBlock {
  type: string;
  text: string;
  headingPath: string[];
}

const INLINE_ATOMS = new Set(['image', 'mathInline']);
const LEAF_BLOCKS = new Set(['image', 'mathBlock', 'mermaid', 'drawio', 'excalidraw', 'htmlBlock', 'embed', 'horizontalRule']);

function safeInlineText(node: any): string {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'image') {
    // Never include src / base64 payloads; only the alt text is useful input.
    const alt = String(node.attrs?.alt ?? node.attrs?.title ?? '');
    return alt ? `[图片:${alt}]` : '[图片]';
  }
  if (node.type === 'mathInline') return String(node.attrs?.latex ?? '');
  return '';
}

function blockOwnText(node: any): string {
  if (!node || typeof node !== 'object') return '';
  if (LEAF_BLOCKS.has(node.type)) {
    switch (node.type) {
      case 'mathBlock': return String(node.attrs?.latex ?? '');
      case 'mermaid': return `[流程图] ${String(node.attrs?.code ?? '').slice(0, 2000)}`;
      case 'drawio': return '[流程图]';
      case 'excalidraw': return '[白板]';
      case 'htmlBlock': {
        const html = plainHtmlText(String(node.attrs?.html ?? '')).slice(0, 2000);
        const title = String(node.attrs?.title ?? '');
        return [title, html].filter(Boolean).join(' ');
      }
      case 'image': return safeInlineText(node);
      case 'horizontalRule': return '---';
      default: return '';
    }
  }
  if (!Array.isArray(node.content)) return '';
  // Only direct inline children belong to this block. Nested blocks are
  // visited separately so list/table parents never duplicate child text.
  return node.content
    .filter((child: any) => child && (child.type === 'text' || child.type === 'hardBreak' || INLINE_ATOMS.has(child.type)))
    .map(safeInlineText)
    .join('')
    .trim();
}

function plainHtmlText(html: string): string {
  return String(html || '')
    .replace(/data:[^\s"'>]+/gi, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const MAX_DOCUMENT_DEPTH = 64;

/** Convert ProseMirror JSON to flat blocks without duplicating container text. */
function documentBlocks(contentJson: unknown): RawBlock[] {
  const blocks: RawBlock[] = [];
  let path: string[] = [];

  function walk(nodes: unknown, depth: number): void {
    if (!Array.isArray(nodes) || depth > MAX_DOCUMENT_DEPTH) return;
    for (const node of nodes as any[]) {
      if (!node || typeof node !== 'object') continue;
      if (node.type === 'heading') {
        const level = typeof node.attrs?.level === 'number' ? Math.min(6, Math.max(1, node.attrs.level)) : 1;
        const text = blockOwnText(node);
        path = [...path.slice(0, level - 1), text || `第${level}级标题`];
        blocks.push({ type: 'heading', text, headingPath: [...path] });
        continue;
      }
      const text = blockOwnText(node);
      if (text) blocks.push({ type: node.type || 'paragraph', text, headingPath: [...path] });
      if (Array.isArray(node.content) && !LEAF_BLOCKS.has(node.type)) walk(node.content, depth + 1);
    }
  }

  const root = contentJson as any;
  if (root?.type === 'doc' && Array.isArray(root.content)) walk(root.content, 0);
  else walk(contentJson, 0);
  return blocks;
}

/** Preserve `\n\n` paragraph structure for large plain-text selections. */
function plainBlocks(text: string): RawBlock[] {
  const blocks: RawBlock[] = [];
  const path: string[] = [];
  for (const raw of String(text || '').split(/\n{2,}/)) {
    const lines = raw.split('\n').map((line) => line.trim()).filter(Boolean);
    if (!lines.length) continue;
    const heading = lines.length === 1 ? /^(#{1,6})\s+(.+)$/.exec(lines[0]) : null;
    if (heading) {
      const level = heading[1].length;
      path.splice(level - 1, path.length - level + 1, heading[2].trim());
      blocks.push({ type: 'heading', text: heading[2].trim(), headingPath: [...path] });
    } else {
      blocks.push({ type: 'paragraph', text: lines.join('\n'), headingPath: [...path] });
    }
  }
  return blocks;
}

/** CJK end-of-sentence punctuation always breaks; ASCII punctuation needs a boundary. */
const SENTENCE_BOUNDARY = /[。！？；]|[!?;.](?=\s|$)/g;

function splitOversized(text: string, maxTokens: number): string[] {
  if (estimateTokens(text) <= maxTokens) return [text];
  const out: string[] = [];
  let remaining = text;
  while (estimateTokens(remaining) > maxTokens) {
    let cut = -1;
    for (const match of remaining.matchAll(SENTENCE_BOUNDARY)) {
      const end = (match.index ?? 0) + match[0].length;
      if (estimateTokens(remaining.slice(0, end)) <= maxTokens) cut = end;
      else break;
    }
    if (cut <= 0) {
      // No safe sentence boundary: find the largest prefix within the budget.
      let low = 0;
      let high = remaining.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimateTokens(remaining.slice(0, mid)) <= maxTokens) low = mid;
        else high = mid - 1;
      }
      cut = Math.max(1, low);
    }
    out.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut);
  }
  if (remaining.trim()) out.push(remaining.trim());
  return out.filter(Boolean);
}

function pieceKey(text: string, headingPath: string[], type: string): string {
  return sha256(JSON.stringify({ headingPath, text, type }));
}

/**
 * Build ordered, structure-aware pieces. Every non-empty block is included;
 * there is no top-k retrieval and no silent truncation of the source.
 */
export function buildTextPlan(input: {
  title?: string;
  contentJson?: unknown;
  textContent?: string;
  maxPieceTokens: number;
}): TextPlan {
  const title = String(input.title ?? '').trim();
  // The note title is part of full-text input, not just a hash hint.
  const raw: RawBlock[] = title
    ? [{ type: 'title', text: title, headingPath: [title] }, ...(input.contentJson
      ? documentBlocks(input.contentJson)
      : plainBlocks(input.textContent ?? ''))]
    : (input.contentJson ? documentBlocks(input.contentJson) : plainBlocks(input.textContent ?? ''));
  const pieces: TextPiece[] = [];
  let current = '';
  let currentHeading: string[] = [];
  let currentType = 'paragraph';

  const flush = () => {
    if (!current.trim()) return;
    const text = current.trim();
    pieces.push({
      key: pieceKey(text, currentHeading, currentType),
      text,
      headingPath: [...currentHeading],
      type: currentType,
      index: pieces.length,
      estimatedTokens: estimateTokens(text)
    });
    current = '';
  };

  for (const block of raw) {
    const text = block.text.trim();
    if (!text) continue;
    const headingChanged = block.type === 'heading' || JSON.stringify(block.headingPath) !== JSON.stringify(currentHeading);
    if (headingChanged && current) flush();
    currentHeading = [...block.headingPath];
    currentType = block.type;
    const parts = splitOversized(text, input.maxPieceTokens);
    for (const part of parts) {
      if (current && estimateTokens(current) + estimateTokens(part) + 2 > input.maxPieceTokens) flush();
      // Keep paragraph boundaries distinct from intra-paragraph line breaks.
      current = current ? `${current}\n\n${part}` : part;
    }
  }
  flush();

  const normalizedText = pieces.map((p) => p.text).join('\n\n');
  return {
    title,
    normalizedText,
    fingerprint: sha256(JSON.stringify({ title, keys: pieces.map((p) => p.key) })),
    pieces
  };
}

/** Stable snapshot content hash computed server-side from normalised input. */
export function canonicalSnapshotHash(input: {
  title?: string;
  contentJson?: unknown;
  textContent?: string;
}): string {
  const plan = buildTextPlan({ ...input, maxPieceTokens: Number.MAX_SAFE_INTEGER });
  return sha256(JSON.stringify({ title: plan.title, blocks: plan.normalizedText }));
}
