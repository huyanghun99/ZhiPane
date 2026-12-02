import { Hono } from 'hono';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { env } from '../env';
import { db } from '../db/client';
import { attachments, pages } from '@zhipane/db';
import { canEditPage, canViewPage } from '../services/permission.service';
import { AttachmentError, storeAttachment } from '../services/attachments.service';

export const attachmentRoutes = new Hono<AppEnv>();
attachmentRoutes.use('*', authMiddleware);

attachmentRoutes.post('/upload', async (c) => {
  const user = c.get('user');
  const form = await c.req.formData();
  const file = form.get('file');
  const pageId = String(form.get('pageId') ?? '');

  if (!(file instanceof File)) return c.json({ error: 'file is required' }, 400);
  if (!pageId) return c.json({ error: 'pageId is required' }, 400);

  // Only trust pageId. Derive space + workspace from the page so a client
  // cannot attach a file to a workspace/space it does not control.
  const [page] = await db.select().from(pages).where(eq(pages.id, pageId)).limit(1);
  if (!page) return c.json({ error: 'Page not found' }, 404);
  if (!(await canEditPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);

  const buffer = Buffer.from(await file.arrayBuffer());
  const mime = file.type || 'application/octet-stream';
  try {
    const row = await storeAttachment({
      workspaceId: page.workspaceId,
      spaceId: page.spaceId,
      pageId,
      uploaderId: user.id,
      fileName: file.name || 'upload',
      mimeType: mime,
      buffer
    });
    return c.json({ attachment: row }, 201);
  } catch (err) {
    if (err instanceof AttachmentError) return c.json({ error: err.message }, err.status as never);
    throw err;
  }
});

attachmentRoutes.get('/', async (c) => {
  const user = c.get('user');
  const pageId = c.req.query('pageId');
  if (!pageId) return c.json({ error: 'pageId is required' }, 400);
  if (!(await canViewPage(user.id, pageId))) return c.json({ error: 'Forbidden' }, 403);
  const rows = await db.select().from(attachments).where(eq(attachments.pageId, pageId));
  return c.json({ attachments: rows });
});

attachmentRoutes.get('/:id/download', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const [row] = await db.select().from(attachments).where(eq(attachments.id, id)).limit(1);
  if (!row) return c.json({ error: 'Not found' }, 404);
  if (!row.pageId || !(await canViewPage(user.id, row.pageId))) return c.json({ error: 'Forbidden' }, 403);
  // storageKey is generated server-side (UUID), never user input -> safe join.
  const buffer = await readFile(join(env.UPLOAD_DIR, row.storageKey));
  const inlineable = /^image\//.test(row.mimeType) || row.mimeType === 'application/pdf';
  const disposition = inlineable ? 'inline' : 'attachment';
  return new Response(buffer, {
    headers: {
      'Content-Type': row.mimeType,
      'Content-Disposition': `${disposition}; filename="${encodeURIComponent(row.fileName)}"`
    }
  });
});

attachmentRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const [row] = await db.select().from(attachments).where(eq(attachments.id, id)).limit(1);
  if (!row) return c.json({ error: 'Not found' }, 404);
  if (!row.pageId || !(await canEditPage(user.id, row.pageId))) return c.json({ error: 'Forbidden' }, 403);
  await db.delete(attachments).where(eq(attachments.id, id));
  await unlink(join(env.UPLOAD_DIR, row.storageKey)).catch(() => {});
  return c.json({ ok: true });
});
