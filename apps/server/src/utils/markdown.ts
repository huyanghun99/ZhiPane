import { randomUUID } from 'node:crypto';
import { deriveHtmlTitle, stripHtmlTags } from './text';

type PMNode = Record<string, unknown>;

function textNode(text: string): PMNode {
  return { type: 'text', text };
}

/**
 * Inline Markdown → ProseMirror text nodes with marks. Block-level syntax is
 * handled by markdownToProseMirror; this keeps markers out of stored text.
 */
const INLINE_RE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\))/g;

export function inlineNodes(text: string): PMNode[] {
  const out: PMNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  INLINE_RE.lastIndex = 0;
  while ((match = INLINE_RE.exec(text)) !== null) {
    if (match.index > last) out.push(textNode(text.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith('**') || token.startsWith('__')) {
      out.push({ type: 'text', text: token.slice(2, -2), marks: [{ type: 'bold' }] });
    } else if (token.startsWith('`')) {
      out.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'code' }] });
    } else if (token.startsWith('[')) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link) out.push({ type: 'text', text: link[1], marks: [{ type: 'link', attrs: { href: link[2] } }] });
      else out.push(textNode(token));
    } else {
      out.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'italic' }] });
    }
    last = match.index + token.length;
  }
  if (last < text.length) out.push(textNode(text.slice(last)));
  return out;
}

/** Plain text extracted from a ProseMirror doc, free of Markdown markers. */
export function docToPlainText(doc: { content: PMNode[] }): string {
  const collect = (node: PMNode): string => {
    if (typeof node.text === 'string') return node.text;
    const attrs = node.attrs as { html?: unknown } | undefined;
    if (node.type === 'htmlBlock' && typeof attrs?.html === 'string') {
      return stripHtmlTags(attrs.html);
    }
    return ((node.content as PMNode[] | undefined) ?? []).map(collect).join('');
  };
  return doc.content.map(collect).filter(Boolean).join('\n\n');
}

function paragraph(text = ''): PMNode {
  const content = inlineNodes(text);
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
}

function cell(text: string, header: boolean): PMNode {
  return {
    type: header ? 'tableHeader' : 'tableCell',
    content: [paragraph(text)]
  };
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  return trimmed.slice(1, -1).split('|').map((v) => v.trim());
}

function isTableDelimiter(row: string[]): boolean {
  return row.length > 0 && row.every((v) => /^:?-{3,}:?$/.test(v));
}

function isBlockStart(line: string): boolean {
  const t = line.trim();
  return !t
    || /^```/.test(t)
    || /^#{1,3}\s+/.test(t)
    || /^\s*[-*+]\s+/.test(t)
    || /^\s*\d+[.)]\s+/.test(t)
    || /^>\s?/.test(t)
    || splitTableRow(t) !== null;
}

/** Minimal GFM-compatible Markdown → ProseMirror converter for MCP/import writes. */
export function markdownToProseMirror(markdown: string): { type: 'doc'; content: PMNode[] } {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const content: PMNode[] = [];
  let i = 0;
  let htmlTitle: string | null = null;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }

    const comment = /^<!--\s*([\s\S]*?)\s*-->$/.exec(trimmed);
    if (comment && /^```(?:html|htm)\s*$/i.test(lines[i + 1]?.trim() ?? '')) {
      htmlTitle = comment[1].trim().slice(0, 500);
      i++;
      continue;
    }

    if (/^```/.test(trimmed)) {
      const language = trimmed.slice(3).trim();
      const html = /^(?:html|htm)$/i.test(language);
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const source = code.join('\n');
      if (html) {
        content.push({
          type: 'htmlBlock',
          attrs: {
            id: randomUUID(),
            html: source,
            title: htmlTitle || deriveHtmlTitle(source) || 'HTML 预览',
            height: 480,
            filename: null
          }
        });
      } else {
        content.push({
          type: 'codeBlock',
          attrs: { language: language || 'plaintext' },
          content: [textNode(source)]
        });
      }
      htmlTitle = null;
      continue;
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      content.push({
        type: 'heading',
        attrs: { level: heading[1].length },
        content: inlineNodes(heading[2].trim())
      });
      i++;
      continue;
    }

    const header = splitTableRow(line);
    const delimiter = splitTableRow(lines[i + 1] ?? '');
    if (header && delimiter && isTableDelimiter(delimiter)) {
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const row = splitTableRow(lines[i]);
        if (!row) break;
        rows.push(row);
        i++;
      }
      const width = Math.max(header.length, ...rows.map((r) => r.length));
      const normalise = (row: string[]) => Array.from({ length: width }, (_, idx) => row[idx] ?? '');
      content.push({
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: normalise(header).map((v) => cell(v, true))
          },
          ...rows.map((row) => ({
            type: 'tableRow',
            content: normalise(row).map((v) => cell(v, false))
          }))
        ]
      });
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote: PMNode[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quote.push(paragraph(lines[i].replace(/^>\s?/, '').trim()));
        i++;
      }
      content.push({ type: 'blockquote', content: quote });
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      const items: PMNode[] = [];
      while (i < lines.length) {
        const match = /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
        if (!match) break;
        items.push({ type: 'listItem', content: [paragraph(match[1].trim())] });
        i++;
      }
      content.push({ type: 'bulletList', content: items });
      continue;
    }

    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      const items: PMNode[] = [];
      while (i < lines.length) {
        const match = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i]);
        if (!match) break;
        items.push({ type: 'listItem', content: [paragraph(match[1].trim())] });
        i++;
      }
      content.push({ type: 'orderedList', attrs: { start: 1 }, content: items });
      continue;
    }

    const paragraphLines: string[] = [trimmed];
    i++;
    while (i < lines.length && !isBlockStart(lines[i])) {
      paragraphLines.push(lines[i].trim());
      i++;
    }
    content.push(paragraph(paragraphLines.join('\n').trim()));
  }

  return { type: 'doc', content };
}

// ------------------------------------------------------------------ ProseMirror → Markdown

/** Rich blocks that a plain Markdown overwrite cannot express losslessly. */
const COMPLEX_BLOCK_TYPES = new Set([
  'excalidraw', 'drawio', 'table', 'mermaid', 'math', 'mathBlock', 'mathInline'
]);

/** True when a plain-markdown overwrite would destroy rich/complex blocks. */
export function hasComplexBlocks(contentJson: unknown): boolean {
  const visit = (node: unknown): boolean => {
    if (!node || typeof node !== 'object') return false;
    const n = node as PMNode;
    if (typeof n.type === 'string' && COMPLEX_BLOCK_TYPES.has(n.type)) return true;
    if (Array.isArray(n.content)) {
      for (const child of n.content) if (visit(child)) return true;
    }
    return false;
  };
  return visit(contentJson);
}

function blockPlaceholder(node: PMNode): string {
  const type = typeof node.type === 'string' ? node.type : 'unknown';
  const attrs = (node.attrs ?? {}) as { id?: unknown };
  const id = typeof attrs.id === 'string' ? attrs.id : '';
  return `<!-- zhipane:block type="${type}" id="${id}" -->`;
}

function inlineToMarkdown(node: PMNode): string {
  if (node.type === 'mathInline') {
    return `$${String((node.attrs as { latex?: unknown } | undefined)?.latex ?? '')}$`;
  }
  if (node.type === 'hardBreak') return '  \n';
  if (typeof node.text === 'string') {
    let text = node.text;
    for (const mark of ((node.marks ?? []) as Array<{ type?: string; attrs?: { href?: unknown } }>)) {
      if (mark.type === 'bold') text = `**${text}**`;
      else if (mark.type === 'italic') text = `*${text}*`;
      else if (mark.type === 'strike') text = `~~${text}~~`;
      else if (mark.type === 'code') text = `\`${text}\``;
      else if (mark.type === 'link') text = `[${text}](${String(mark.attrs?.href ?? '')})`;
    }
    return text;
  }
  if (Array.isArray(node.content)) return (node.content as PMNode[]).map(inlineToMarkdown).join('');
  return '';
}

/** Render a node's inline children, joining paragraph-like children with sep. */
function contentText(node: PMNode, sep = ''): string {
  const content = Array.isArray(node.content) ? (node.content as PMNode[]) : [];
  return content.map(inlineToMarkdown).filter((v) => v !== '').join(sep);
}

function codeText(node: PMNode): string {
  const content = Array.isArray(node.content) ? (node.content as PMNode[]) : [];
  return content.map((n) => (typeof n.text === 'string' ? n.text : inlineToMarkdown(n))).join('');
}

function tableCellText(cell: PMNode): string {
  return contentText(cell, ' ').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function tableRowMarkdown(row: PMNode): string {
  const cells = Array.isArray(row.content) ? (row.content as PMNode[]) : [];
  return `| ${cells.map(tableCellText).join(' | ')} |`;
}

function blockToMarkdown(node: PMNode): string {
  switch (node.type) {
    case 'heading': {
      const raw = Number((node.attrs as { level?: unknown } | undefined)?.level ?? 2);
      const level = Math.min(6, Math.max(1, Number.isFinite(raw) ? raw : 2));
      return `${'#'.repeat(level)} ${contentText(node)}`.trimEnd();
    }
    case 'paragraph':
      return contentText(node);
    case 'bulletList': {
      const items = Array.isArray(node.content) ? (node.content as PMNode[]) : [];
      return items.map((item) => `- ${contentText(item, ' ')}`).join('\n');
    }
    case 'orderedList': {
      const raw = Number((node.attrs as { start?: unknown } | undefined)?.start ?? 1);
      const start = Number.isFinite(raw) ? raw : 1;
      const items = Array.isArray(node.content) ? (node.content as PMNode[]) : [];
      return items.map((item, i) => `${start + i}. ${contentText(item, ' ')}`).join('\n');
    }
    case 'taskList': {
      const items = Array.isArray(node.content) ? (node.content as PMNode[]) : [];
      return items.map((item) => {
        const checked = (item.attrs as { checked?: unknown } | undefined)?.checked === true;
        return `- [${checked ? 'x' : ' '}] ${contentText(item, ' ')}`;
      }).join('\n');
    }
    case 'listItem':
      return `- ${contentText(node, ' ')}`;
    case 'taskItem': {
      const checked = (node.attrs as { checked?: unknown } | undefined)?.checked === true;
      return `- [${checked ? 'x' : ' '}] ${contentText(node, ' ')}`;
    }
    case 'blockquote':
      return contentText(node, '\n').split('\n').map((line) => `> ${line}`).join('\n');
    case 'codeBlock': {
      const language = String((node.attrs as { language?: unknown } | undefined)?.language ?? '');
      return `\`\`\`${language}\n${codeText(node)}\n\`\`\``;
    }
    case 'mermaid': {
      const attrs = (node.attrs ?? {}) as { code?: unknown };
      const code = String(attrs.code ?? codeText(node));
      return `\`\`\`mermaid\n${code}\n\`\`\``;
    }
    case 'mathBlock':
    case 'math': {
      const attrs = (node.attrs ?? {}) as { latex?: unknown };
      return `$$\n${String(attrs.latex ?? codeText(node))}\n$$`;
    }
    case 'table': {
      const rows = Array.isArray(node.content) ? (node.content as PMNode[]) : [];
      if (!rows.length) return blockPlaceholder(node);
      const width = Array.isArray(rows[0].content) ? (rows[0].content as PMNode[]).length : 0;
      return [
        tableRowMarkdown(rows[0]),
        `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
        ...rows.slice(1).map(tableRowMarkdown)
      ].join('\n');
    }
    case 'htmlBlock': {
      const attrs = (node.attrs ?? {}) as { title?: unknown; html?: unknown };
      const title = String(attrs.title ?? '') || 'HTML 预览';
      return `<!-- ${title} -->\n\`\`\`html\n${String(attrs.html ?? codeText(node))}\n\`\`\``;
    }
    case 'image': {
      const attrs = (node.attrs ?? {}) as { src?: unknown; alt?: unknown; title?: unknown };
      const src = String(attrs.src ?? '');
      const alt = String(attrs.alt ?? '');
      const title = attrs.title ? ` "${String(attrs.title)}"` : '';
      return `![${alt}](${src}${title})`;
    }
    case 'horizontalRule':
      return '---';
    default:
      // excalidraw / drawio / embed / media and any unknown custom node must
      // never be silently dropped when converting back to markdown.
      return blockPlaceholder(node);
  }
}

/** Convert a ProseMirror doc (or node list) into Markdown without losing blocks. */
export function proseMirrorToMarkdown(contentJson: unknown): string {
  const doc = contentJson as { type?: unknown; content?: unknown } | null;
  const nodes: PMNode[] = doc && doc.type === 'doc' && Array.isArray(doc.content)
    ? doc.content as PMNode[]
    : Array.isArray(contentJson) ? contentJson as PMNode[] : [];
  return nodes.map(blockToMarkdown).filter((s) => s.trim().length > 0).join('\n\n');
}
