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

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }

    if (/^```/.test(trimmed)) {
      const language = trimmed.slice(3).trim();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      content.push({
        type: 'codeBlock',
        attrs: { language: language || 'plaintext' },
        content: [textNode(code.join('\n'))]
      });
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
