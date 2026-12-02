import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { attachments } from '@zhipane/db';
import { db } from '../db/client';
import { env } from '../env';

/**
 * Single source of truth for storing an uploaded binary: used by the browser
 * multipart route and by the MCP `kb_upload_asset` tool (base64 in JSON-RPC).
 * Keeping the rules here means both paths share the same size/MIME allow-list,
 * sanitised names and on-disk layout.
 */

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

// No executable / html / svg uploads: those could lead to stored XSS or RCE.
export const ALLOWED_MIME = new Set<string>([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif',
  'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'video/mp4', 'video/webm', 'audio/mpeg', 'audio/wav', 'audio/webm'
]);

export class AttachmentError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'AttachmentError';
  }
}

/** Presentation-only name. The on-disk key is a generated UUID, so path
 *  traversal is impossible regardless of what the caller sends. */
export function sanitizeFileName(raw: string): string {
  const noPath = (raw || 'upload').replace(/[/\\]/g, '_');
  return noPath.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) || 'upload';
}

export interface StoreAttachmentInput {
  workspaceId: string;
  spaceId: string;
  pageId: string;
  uploaderId: string;
  fileName: string;
  mimeType: string;
  buffer: Buffer;
  /** Optional lower ceiling (MCP base64 payloads are expanded ~33%). */
  maxBytes?: number;
}

export async function storeAttachment(input: StoreAttachmentInput) {
  const limit = Math.min(input.maxBytes ?? MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES);
  if (input.buffer.length === 0) throw new AttachmentError('empty file', 400);
  if (input.buffer.length > limit) throw new AttachmentError('file too large', 413);
  if (!ALLOWED_MIME.has(input.mimeType)) throw new AttachmentError('unsupported file type', 415);

  const safeName = sanitizeFileName(input.fileName);
  const ext = safeName.includes('.') ? '.' + safeName.split('.').pop()!.slice(0, 12) : '';
  const storageKey = join(input.workspaceId, input.spaceId, `${randomUUID()}${ext}`);
  const diskPath = join(env.UPLOAD_DIR, storageKey);
  await mkdir(join(env.UPLOAD_DIR, input.workspaceId, input.spaceId), { recursive: true });
  await writeFile(diskPath, input.buffer);

  const [row] = await db.insert(attachments).values({
    workspaceId: input.workspaceId,
    spaceId: input.spaceId,
    pageId: input.pageId,
    uploaderId: input.uploaderId,
    fileName: safeName,
    mimeType: input.mimeType,
    sizeBytes: input.buffer.length,
    storageDriver: 'local',
    storageKey
  }).returning();
  return row;
}

export function attachmentSrc(id: string): string {
  return `/api/attachments/${id}/download`;
}
