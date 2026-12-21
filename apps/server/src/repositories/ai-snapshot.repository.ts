import { randomUUID } from 'node:crypto';
import { env } from '../env';
import { canonicalSnapshotHash } from '../utils/ai-text-plan';
import { AI_TRANSFORM_LIMITS } from '@zhipane/shared';

export interface SnapshotScope {
  userId: string;
  workspaceId: string;
  spaceId: string;
  pageId?: string;
  draftId?: string;
}

export interface SnapshotRecord extends SnapshotScope {
  snapshotId: string;
  title: string;
  contentJson: unknown;
  textContent: string;
  hash: string;
  createdAt: number;
  expiresAt: number;
  bytes: number;
}

const MAX_ATTR_CHARS = 4000;

const MAX_DEPTH = 64;

/** Keep text structure only: no attachment binaries, no Base64 image payloads. */
function sanitizeContent(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return null;
  if (Array.isArray(value)) {
    return depth >= MAX_DEPTH ? [] : value.map((child) => sanitizeContent(child, depth + 1));
  }
  if (!value || typeof value !== 'object') return value;
  const node = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof node.type === 'string') out.type = node.type;
  if (typeof node.text === 'string') out.text = node.text;
  if (node.attrs && typeof node.attrs === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(node.attrs as Record<string, unknown>)) {
      if (typeof val === 'string') {
        if (/^data:/i.test(val.trim()) || val.length > MAX_ATTR_CHARS) continue;
      }
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') clean[key] = val;
    }
    out.attrs = clean;
  }
  if (Array.isArray(node.content)) {
    out.content = depth >= MAX_DEPTH ? [] : node.content.map((child) => sanitizeContent(child, depth + 1));
  }
  return out;
}

/**
 * Process-local LRU + TTL snapshot store. Snapshots are temporary AI inputs;
 * they are never saved as notes, indexed, or vectorised. A restart simply
 * invalidates them and the client re-uploads once.
 */
export class AiSnapshotRepository {
  private readonly store = new Map<string, SnapshotRecord>();
  private bytes = 0;

  create(input: {
    scope: SnapshotScope;
    title: string;
    contentJson: unknown;
    textContent: string;
  }): SnapshotRecord {
    const contentJson = sanitizeContent(input.contentJson);
    const bytes = Buffer.byteLength(JSON.stringify(contentJson), 'utf8') + Buffer.byteLength(input.textContent, 'utf8');
    if (bytes > AI_TRANSFORM_LIMITS.maxSnapshotBytes) {
      throw new Error('快照内容超过允许大小');
    }
    const hash = canonicalSnapshotHash({
      title: input.title,
      contentJson,
      textContent: input.textContent
    });
    const now = Date.now();
    const record: SnapshotRecord = {
      ...input.scope,
      snapshotId: randomUUID(),
      title: input.title,
      contentJson,
      textContent: input.textContent,
      hash,
      createdAt: now,
      expiresAt: now + env.AI_TRANSFORM_SNAPSHOT_TTL_MS,
      bytes
    };
    this.store.set(record.snapshotId, record);
    this.bytes += bytes;
    this.evict();
    return record;
  }

  /**
   * Missing/expired snapshots are discarded; a scope mismatch only denies the
   * caller — it must never delete another user's still-valid snapshot.
   */
  get(snapshotId: string, scope: SnapshotScope): SnapshotRecord | null {
    const record = this.store.get(snapshotId);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) {
      this.delete(snapshotId);
      return null;
    }
    if (!this.matches(record, scope)) return null;
    // Refresh LRU order.
    this.store.delete(snapshotId);
    this.store.set(snapshotId, record);
    return record;
  }

  private matches(record: SnapshotRecord, scope: SnapshotScope): boolean {
    return record.userId === scope.userId
      && record.workspaceId === scope.workspaceId
      && record.spaceId === scope.spaceId
      && (record.pageId ?? '') === (scope.pageId ?? '')
      && (record.draftId ?? '') === (scope.draftId ?? '');
  }

  private delete(snapshotId: string): void {
    const record = this.store.get(snapshotId);
    if (!record) return;
    this.store.delete(snapshotId);
    this.bytes -= record.bytes;
  }

  private evict(): void {
    while (this.store.size > env.AI_TRANSFORM_SNAPSHOT_MAX_ENTRIES || this.bytes > env.AI_TRANSFORM_SNAPSHOT_MAX_BYTES) {
      const oldest = this.store.keys().next().value as string | undefined;
      if (!oldest) break;
      this.delete(oldest);
    }
  }

  clear(): void {
    this.store.clear();
    this.bytes = 0;
  }
}

export const aiSnapshotRepository = new AiSnapshotRepository();
