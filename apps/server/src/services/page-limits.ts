import { Buffer } from 'node:buffer';

/** Hard cap for a single page body, enforced by both REST and MCP writes. */
export const MAX_CONTENT_JSON_BYTES = 8 * 1024 * 1024; // 8 MiB

export function contentJsonSize(v: unknown): number {
  if (v === undefined || v === null) return 0;
  try { return Buffer.byteLength(JSON.stringify(v), 'utf8'); } catch { return 0; }
}

export function contentJsonTooLarge(v: unknown): boolean {
  return contentJsonSize(v) > MAX_CONTENT_JSON_BYTES;
}

export const CONTENT_TOO_LARGE_MESSAGE =
  `PAYLOAD_TOO_LARGE: contentJson exceeds ${MAX_CONTENT_JSON_BYTES} bytes; split the note or reduce embedded elements`;
