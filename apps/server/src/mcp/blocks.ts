import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  HTML_BLOCK_MAX_BYTES, deriveHtmlTitle, htmlBlockBytes, stripHtmlTags
} from '../utils/text';

/**
 * High-level block vocabulary for Agent/MCP writes.
 *
 * Desktop agents should never have to hand-craft ProseMirror JSON (node names,
 * attribute names and the `id` convention all live in the web editor). They
 * describe *what* they want; this module turns it into the exact node shapes
 * registered in apps/web/src/editor/RichEditor.tsx and validates every field.
 */

const SAFE_URL = /^(https?:\/\/|\/api\/attachments\/)/i;
const SAFE_PREVIEW = /^(https?:\/\/|\/api\/attachments\/|data:image\/(?:png|jpeg|gif|webp|avif|bmp|svg\+xml)[;,])/i;

const assetUrl = z.string().min(1).max(4000).refine(
  (v) => SAFE_URL.test(v),
  'Use an http(s) URL or a /api/attachments/<id>/download path (upload first with kb_upload_asset)'
);
const previewUrl = z.string().max(2_000_000).optional().refine(
  (v) => !v || SAFE_PREVIEW.test(v),
  'Use an http(s) URL, an attachment path or a safe image data URL (SVG/PNG/etc.)'
);
const width = z.number().int().min(50).max(4000).optional();

export const blockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('paragraph'), text: z.string().max(20_000).default('') }),
  z.object({
    type: z.literal('heading'), text: z.string().min(1).max(4000),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2)
  }),
  z.object({ type: z.literal('bulletList'), items: z.array(z.string().max(4000)).min(1).max(200) }),
  z.object({
    type: z.literal('codeBlock'), code: z.string().max(200_000),
    language: z.string().max(40).default('plaintext')
  }),
  z.object({
    type: z.literal('table'),
    header: z.array(z.string().max(4000)).min(1).max(200),
    rows: z.array(z.array(z.string().max(4000)).max(200)).max(5000)
  }),
  z.object({
    type: z.literal('image'), src: assetUrl,
    alt: z.string().max(500).default(''), title: z.string().max(500).optional(),
    width, align: z.enum(['left', 'center', 'right']).default('left')
  }),
  z.object({
    type: z.literal('excalidraw'),
    elements: z.array(z.unknown()).max(5000).default([]),
    appState: z.record(z.unknown()).default({}),
    files: z.record(z.unknown()).default({}),
    preview: previewUrl, width
  }),
  z.object({
    type: z.literal('drawio'), xml: z.string().min(1).max(2_000_000),
    preview: previewUrl, width
  }),
  z.object({ type: z.literal('mermaid'), code: z.string().min(1).max(20_000) }),
  z.object({
    type: z.literal('embed'),
    url: z.string().url().max(4000).refine((v) => /^https?:\/\//i.test(v), 'Only http(s) URLs'),
    title: z.string().max(500).default('')
  }),
  z.object({ type: z.literal('mathBlock'), latex: z.string().min(1).max(20_000) }),
  z.object({
    type: z.literal('htmlBlock'),
    html: z.string().refine(
      (v) => htmlBlockBytes(v) <= HTML_BLOCK_MAX_BYTES,
      `HTML source exceeds the 1MB per-block limit (${HTML_BLOCK_MAX_BYTES} bytes)`
    ),
    title: z.string().max(500).default(''),
    height: z.number().int().min(200).max(1600).default(480),
    filename: z.string().max(500).optional()
  }),
  z.object({
    type: z.literal('media'), kind: z.enum(['video', 'audio', 'pdf', 'file']),
    src: assetUrl, attachmentId: z.string().uuid().optional(),
    fileName: z.string().max(500).default(''), mimeType: z.string().max(120).default(''),
    size: z.number().int().min(0).optional()
  })
]);

export type BlockInput = z.infer<typeof blockSchema>;
export type PMNode = Record<string, unknown>;

export const BLOCK_TYPES = [
  'paragraph', 'heading', 'bulletList', 'codeBlock', 'table', 'image',
  'excalidraw', 'drawio', 'mermaid', 'embed', 'mathBlock', 'htmlBlock', 'media'
] as const;

/** Shown in the MCP tool descriptor so an LLM can build valid arguments. */
export const BLOCKS_DESCRIPTION = [
  'Blocks to insert (1-50). Each item is {type, ...fields}:',
  'paragraph{text}; heading{text,level:1|2|3}; bulletList{items:string[]};',
  'codeBlock{code,language}; table{header:string[],rows:string[][]};',
  'image{src,alt,title,width,align:left|center|right};',
  'excalidraw{elements:ExcalidrawElement[],appState,files,preview,width};',
  'drawio{xml:mxGraph XML,preview,width}; mermaid{code}; embed{url,title};',
  'mathBlock{latex}; htmlBlock{html,title,height:200-1600,filename};',
  'media{kind:video|audio|pdf|file,src,attachmentId,fileName,mimeType,size}.',
  'htmlBlock renders in a sandboxed iframe; html is capped at 1MB per block;',
  'image/media src must be an http(s) URL or /api/attachments/<id>/download',
  '(use kb_upload_asset first for binary files). preview may also be an image data URL;',
  'for draw.io/excalidraw pass a preview SVG so the diagram is visible without opening the editor.'
].join(' ');

/** JSON-Schema fragment used by toolDescriptors(). Validation itself is the Zod union above. */
export const BLOCKS_JSON_SCHEMA = {
  type: 'array', minItems: 1, maxItems: 50, description: BLOCKS_DESCRIPTION,
  items: {
    type: 'object', required: ['type'], additionalProperties: true,
    properties: {
      type: { type: 'string', enum: [...BLOCK_TYPES] },
      text: { type: 'string' }, level: { type: 'number' }, items: { type: 'array', items: { type: 'string' } },
      code: { type: 'string' }, language: { type: 'string' },
      header: { type: 'array', items: { type: 'string' } },
      rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
      src: { type: 'string' }, alt: { type: 'string' }, title: { type: 'string' },
      width: { type: 'number' }, align: { type: 'string' },
      elements: { type: 'array', items: { type: 'object' } },
      appState: { type: 'object' }, files: { type: 'object' },
      preview: { type: 'string' }, xml: { type: 'string' },
      url: { type: 'string' }, latex: { type: 'string' },
      html: { type: 'string', maxLength: HTML_BLOCK_MAX_BYTES, description: 'Single-file HTML preview (UTF-8 ≤ 1MB)' },
      height: { type: 'number', minimum: 200, maximum: 1600 },
      filename: { type: 'string' },
      kind: { type: 'string', enum: ['video', 'audio', 'pdf', 'file'] },
      attachmentId: { type: 'string' }, fileName: { type: 'string' },
      mimeType: { type: 'string' }, size: { type: 'number' }
    }
  }
};

/** Every advanced block built with createZhipaneBlock() carries a stable id. */
function blockId(): string { return randomUUID(); }

function textNode(text: string) { return { type: 'text', text }; }
function paragraph(text: string) {
  return { type: 'paragraph', ...(text ? { content: [textNode(text)] } : {}) };
}

export function toProseMirrorNodes(blocks: BlockInput[]): PMNode[] {
  return blocks.map((b): PMNode => {
    switch (b.type) {
      case 'paragraph':
        return paragraph(b.text);
      case 'heading':
        return { type: 'heading', attrs: { level: b.level }, content: [textNode(b.text)] };
      case 'bulletList':
        return {
          type: 'bulletList',
          content: b.items.map((t) => ({
            type: 'listItem', content: [paragraph(t)]
          }))
        };
      case 'codeBlock':
        return { type: 'codeBlock', attrs: { language: b.language }, content: [textNode(b.code)] };
      case 'table': {
        const width = Math.max(b.header.length, ...b.rows.map((r) => r.length));
        const normalise = (row: string[], header: boolean) =>
          Array.from({ length: width }, (_, idx) => ({
            type: header ? 'tableHeader' : 'tableCell',
            content: [paragraph(row[idx] ?? '')]
          }));
        return {
          type: 'table',
          content: [
            { type: 'tableRow', content: normalise(b.header, true) },
            ...b.rows.map((row) => ({ type: 'tableRow', content: normalise(row, false) }))
          ]
        };
      }
      case 'image':
        return {
          type: 'image',
          attrs: {
            src: b.src, alt: b.alt, title: b.title ?? null,
            width: b.width ?? null, align: b.align
          }
        };
      case 'excalidraw':
        return {
          type: 'excalidraw',
          attrs: {
            id: blockId(), elements: b.elements, appState: b.appState,
            files: b.files, preview: b.preview ?? '', width: b.width ?? null
          }
        };
      case 'drawio':
        return {
          type: 'drawio',
          attrs: {
            id: blockId(), xml: b.xml, preview: b.preview ?? '', width: b.width ?? null
          }
        };
      case 'mermaid':
        return { type: 'mermaid', attrs: { id: blockId(), code: b.code } };
      case 'embed':
        return { type: 'embed', attrs: { id: blockId(), url: b.url, title: b.title } };
      case 'mathBlock':
        return { type: 'mathBlock', attrs: { id: blockId(), latex: b.latex } };
      case 'htmlBlock':
        return {
          type: 'htmlBlock',
          attrs: {
            id: blockId(),
            html: b.html,
            title: b.title || deriveHtmlTitle(b.html) || 'HTML 预览',
            height: b.height,
            filename: b.filename ?? null
          }
        };
      case 'media':
        return {
          type: b.kind,
          attrs: {
            id: blockId(), src: b.src, attachmentId: b.attachmentId ?? null,
            fileName: b.fileName, mimeType: b.mimeType, size: b.size ?? null
          }
        };
    }
  });
}

/**
 * Diagram/media blocks carry no `text` nodes, so extractTextFromProseMirrorJson
 * would index none of their content. Keep their human-readable parts searchable.
 */
export function blocksText(blocks: BlockInput[]): string {
  const chunks: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case 'paragraph': case 'heading': chunks.push(b.text); break;
      case 'bulletList': chunks.push(...b.items); break;
      case 'codeBlock': chunks.push(b.code); break;
      case 'table': chunks.push(b.header.join(' '), ...b.rows.map((r) => r.join(' '))); break;
      case 'image': if (b.alt) chunks.push(b.alt); break;
      case 'mermaid': chunks.push(b.code); break;
      case 'drawio': chunks.push(b.xml.replace(/<[^>]+>/g, ' ').slice(0, 2000)); break;
      case 'mathBlock': chunks.push(b.latex); break;
      case 'htmlBlock': {
        chunks.push(b.title || deriveHtmlTitle(b.html) || b.filename || 'HTML 预览');
        const text = stripHtmlTags(b.html).slice(0, 20_000);
        if (text) chunks.push(text);
        break;
      }
      case 'embed': chunks.push(b.title || b.url); break;
      case 'media': if (b.fileName) chunks.push(b.fileName); break;
      case 'excalidraw':
        for (const el of b.elements) {
          const text = (el as { text?: unknown } | null)?.text;
          if (typeof text === 'string') chunks.push(text);
        }
        break;
    }
  }
  return chunks.join('\n').trim();
}

/** Normalise an existing page body before appending nodes. */
export function docFrom(content: unknown): { type: 'doc'; content: PMNode[] } {
  const doc = content as { type?: string; content?: unknown } | null;
  if (doc?.type === 'doc' && Array.isArray(doc.content)) {
    return { type: 'doc', content: doc.content as PMNode[] };
  }
  return { type: 'doc', content: [] };
}
