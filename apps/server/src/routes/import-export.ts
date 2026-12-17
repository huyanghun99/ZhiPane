import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { eq, sql } from 'drizzle-orm';
import { importMarkdownSchema } from '@zhipane/shared';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { db } from '../db/client';
import { pages } from '@zhipane/db';
import { canViewPage, canViewSpace, canEditSpace } from '../services/permission.service';
import { enqueueJob } from '../services/job-runner';
import { assertHtmlBlockSizes, extractTextFromProseMirrorJson, tokenizeChineseFriendly } from '../utils/text';
import { markdownToProseMirror } from '../utils/markdown';
import { projectPagesForReadonly } from '../services/task-source-projection.service';

export const importExportRoutes = new Hono<AppEnv>();
importExportRoutes.use('*', authMiddleware);

/** Serialize a ProseMirror inline node back to Markdown, preserving marks. */
function nodeToMarkdown(node: any): string {
  let text = typeof node?.text === 'string'
    ? node.text
    : ((node?.content ?? []) as unknown[]).map(nodeToMarkdown).join('');
  for (const mark of ((node?.marks ?? []) as Array<{ type: string; attrs?: { href?: string } }>)) {
    if (mark.type === 'bold') text = `**${text}**`;
    else if (mark.type === 'italic') text = `*${text}*`;
    else if (mark.type === 'code') text = `\`${text}\``;
    else if (mark.type === 'link') text = `[${text}](${mark.attrs?.href ?? ''})`;
  }
  return text;
}

function tableRowMarkdown(row: any): string {
  return `| ${(row?.content ?? []).map((cell: unknown) => nodeToMarkdown(cell).replace(/\|/g, '\\|')).join(' | ')} |`;
}

/** Serialize nested task lists as real Markdown checkboxes, one todo per line. */
function taskListMarkdown(list: any, indent = ''): string[] {
  const lines: string[] = [];
  for (const item of (list?.content ?? []) as any[]) {
    if (item?.type !== 'taskItem') continue;
    const inline: string[] = [];
    const nested: any[] = [];
    for (const child of (item.content ?? []) as any[]) {
      if (child?.type === 'taskList') nested.push(child);
      else inline.push(nodeToMarkdown(child));
    }
    const label = inline.join(' ').replace(/\s+/g, ' ').trim();
    const checked = item.attrs?.checked === true;
    lines.push(`${indent}- [${checked ? 'x' : ' '}] ${label}`.trimEnd());
    for (const child of nested) lines.push(...taskListMarkdown(child, `${indent}  `));
  }
  return lines;
}

export function docToMarkdown(title: string, contentJson: unknown, textContent: string): string {
  const lines: string[] = [`# ${title}`, ''];
  if (contentJson && typeof contentJson === 'object' && 'content' in (contentJson as Record<string, unknown>)) {
    const doc = contentJson as { content?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }> };
    for (const block of doc.content ?? []) {
      if (block.type === 'heading') {
        lines.push(`## ${(block.content ?? []).map(nodeToMarkdown).join('')}`, '');
      } else if (block.type === 'htmlBlock') {
        const attrs = (block as unknown as { attrs?: Record<string, unknown> }).attrs ?? {};
        const title = String(attrs.title ?? '') || 'HTML 预览';
        const source = String(attrs.html ?? '');
        lines.push(`<!-- ${title} -->`, '```html', source, '```', '');
      } else if (block.type === 'codeBlock') {
        lines.push('```', (block.content ?? []).map((n) => n.text ?? '').join(''), '```', '');
      } else if (block.type === 'taskList') {
        lines.push(...taskListMarkdown(block), '');
      } else if (block.type === 'table') {
        const rows = (block as unknown as { content?: unknown[] }).content ?? [];
        if (rows.length) {
          lines.push(tableRowMarkdown(rows[0]));
          const width = (rows[0] as { content?: unknown[] }).content?.length ?? 0;
          lines.push(`| ${Array.from({ length: width }, () => '---').join(' | ')} |`);
          for (const row of rows.slice(1)) lines.push(tableRowMarkdown(row));
          lines.push('');
        }
      } else {
        const text = (block.content ?? []).map(nodeToMarkdown).join('');
        if (text) lines.push(text, '');
      }
    }
  } else if (textContent) {
    lines.push(textContent);
  }
  return lines.join('\n');
}

importExportRoutes.post('/export/page/:pageId', async (c) => {
  const user = c.get('user');
  const pageId = c.req.param('pageId');
  if (!(await canViewPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const [page] = await db.select().from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!page) return c.json({ error: 'Not found' }, 404);
  const [projected] = await projectPagesForReadonly([{
    id: page.id, title: page.title, contentJson: page.contentJson
  }]);
  return c.json({
    format: 'markdown',
    title: page.title,
    markdown: docToMarkdown(page.title, projected.contentJson, page.textContent),
    pageId: page.id
  });
});

importExportRoutes.post('/export/space/:spaceId', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.param('spaceId');
  if (!(await canViewSpace(user.id, spaceId))) return c.json({ error: 'Forbidden' }, 403);
  const rows = await db.execute(sql`SELECT id, title, content_json, text_content FROM pages WHERE space_id = ${spaceId} AND status = 'normal' ORDER BY created_at ASC`);
  const pageRows = rows.rows as Array<{ id: string; title: string; content_json: unknown; text_content: string }>;
  // One batched projection for the whole space: no per-node task queries.
  const projected = await projectPagesForReadonly(pageRows.map((row) => ({
    id: row.id, title: row.title, contentJson: row.content_json
  })));
  const bodies = new Map(projected.map((p) => [p.id, p.contentJson]));
  const sections: string[] = [];
  for (const row of pageRows) {
    sections.push(docToMarkdown(row.title, bodies.get(row.id) ?? row.content_json, row.text_content));
    sections.push('---', '');
  }
  return c.json({ format: 'markdown', spaceId, markdown: sections.join('\n') });
});

importExportRoutes.post('/import/markdown', zValidator('json', importMarkdownSchema), async (c) => {
  const user = c.get('user');
  const input = c.req.valid('json');
  if (!(await canEditSpace(user.id, input.spaceId))) return c.json({ error: 'Forbidden' }, 403);
  const contentJson = markdownToProseMirror(input.content);
  try {
    assertHtmlBlockSizes(contentJson);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
  const textContent = extractTextFromProseMirrorJson(contentJson);
  const [page] = await db.insert(pages).values({
    workspaceId: input.workspaceId, spaceId: input.spaceId, title: input.title,
    contentJson,
    textContent, ftsTokens: tokenizeChineseFriendly(`${input.title}\n${textContent}`),
    createdById: user.id, updatedById: user.id, llmDirtyReason: 'import'
  }).returning();
  await enqueueJob({ workspaceId: page.workspaceId, spaceId: page.spaceId, entityType: 'page', entityId: page.id, type: 'page.process_llm', runAfterSeconds: 30 });
  return c.json({ page }, 201);
});
