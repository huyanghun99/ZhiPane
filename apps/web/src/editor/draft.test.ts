import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadDraft, saveDraft, clearDraft, draftEquals, migrateLegacyDraft, type DraftScope
} from './draft';

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(key: string) { return this.data.get(key) ?? null; }
  setItem(key: string, value: string) { this.data.set(key, String(value)); }
  removeItem(key: string) { this.data.delete(key); }
  clear() { this.data.clear(); }
}

const A: DraftScope = { userId: 'user-a', workspaceId: 'ws-1', pageId: 'page-1' };
const B: DraftScope = { userId: 'user-b', workspaceId: 'ws-1', pageId: 'page-1' };
const OTHER_PAGE: DraftScope = { userId: 'user-a', workspaceId: 'ws-1', pageId: 'page-2' };

const draft = { title: '草稿', doc: { type: 'doc', content: [] }, savedAt: 123 };

describe('local drafts', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', new MemoryStorage());
  });

  it('isolates drafts by user, workspace and page', () => {
    saveDraft(A, draft);
    expect(loadDraft(A)?.draft).toEqual(draft);
    expect(loadDraft(B)).toBeNull();
    expect(loadDraft(OTHER_PAGE)).toBeNull();
    expect(loadDraft({ ...A, workspaceId: 'ws-2' })).toBeNull();
  });

  it('claims a legacy page-keyed draft only for the authorised scope', () => {
    localStorage.setItem('zhipane:draft:page-1', JSON.stringify(draft));
    expect(loadDraft(A)?.source).toBe('legacy');
    expect(loadDraft(B)?.source).toBe('legacy');

    expect(migrateLegacyDraft(A).ok).toBe(true);
    expect(loadDraft(A)?.source).toBe('scoped');
    // Once claimed, the other account cannot inherit the same draft.
    expect(loadDraft(B)).toBeNull();
    expect(localStorage.getItem('zhipane:draft:page-1')).toBeNull();
  });

  it('does not delete the legacy copy when the scoped write fails', () => {
    localStorage.setItem('zhipane:draft:page-1', JSON.stringify(draft));
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(migrateLegacyDraft(A).ok).toBe(false);
    expect(localStorage.getItem('zhipane:draft:page-1')).toBe(JSON.stringify(draft));
    vi.restoreAllMocks();
  });

  it('clears both the scoped and legacy keys', () => {
    saveDraft(A, draft);
    localStorage.setItem('zhipane:draft:page-1', JSON.stringify(draft));
    clearDraft(A);
    expect(loadDraft(A)).toBeNull();
    expect(localStorage.getItem('zhipane:draft:page-1')).toBeNull();
  });

  it('compares title and body exactly', () => {
    expect(draftEquals(draft, '草稿', draft.doc)).toBe(true);
    expect(draftEquals(draft, '别的标题', draft.doc)).toBe(false);
    expect(draftEquals(draft, '草稿', { type: 'doc', content: [{ type: 'paragraph' }] })).toBe(false);
  });
});
