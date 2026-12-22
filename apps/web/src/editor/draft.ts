/**
 * Local draft persistence.
 *
 * Drafts are keyed by (user, workspace, page): a page id alone is not a
 * stable owner boundary on a shared browser. The one legacy `zhipane:draft:`
 * namespace is read only through `migrateLegacyDraft`, which the caller may
 * invoke *after* the server has confirmed the current user can read that page.
 * Once claimed, the legacy key is removed so another account cannot inherit it.
 */
export interface LocalDraft {
  title: string;
  doc: unknown;
  savedAt: number;
}

export interface DraftScope {
  userId: string;
  workspaceId: string;
  pageId: string;
}

export interface DraftWriteResult {
  ok: boolean;
  error?: unknown;
}

/** Where a recovered draft came from. Only relevant for migration bookkeeping. */
export type DraftSource = 'scoped' | 'legacy';

export interface LoadedDraft {
  draft: LocalDraft;
  source: DraftSource;
}

const keyFor = (s: DraftScope) =>
  `zhipane:draft:v2:${s.userId}:${s.workspaceId}:${s.pageId}`;
const legacyKeyFor = (pageId: string) => `zhipane:draft:${pageId}`;

function parse(raw: string | null): LocalDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as LocalDraft;
    if (!parsed || typeof parsed !== 'object' || !('doc' in parsed)) return null;
    if (typeof parsed.title !== 'string' || typeof parsed.savedAt !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Read the draft for the current scope. A legacy draft is returned as-is but
 * is NOT migrated here — migration is an explicit, authorised step.
 */
export function loadDraft(scope: DraftScope): LoadedDraft | null {
  try {
    const scoped = parse(localStorage.getItem(keyFor(scope)));
    if (scoped) return { draft: scoped, source: 'scoped' };
  } catch {
    /* storage may be unavailable */
  }
  if (!scope.pageId) return null;
  try {
    const legacy = parse(localStorage.getItem(legacyKeyFor(scope.pageId)));
    return legacy ? { draft: legacy, source: 'legacy' } : null;
  } catch {
    return null;
  }
}

export function saveDraft(scope: DraftScope, draft: LocalDraft): DraftWriteResult {
  try {
    localStorage.setItem(keyFor(scope), JSON.stringify(draft));
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

export function clearDraft(scope: DraftScope): void {
  try {
    localStorage.removeItem(keyFor(scope));
  } catch {
    /* ignore */
  }
  try {
    localStorage.removeItem(legacyKeyFor(scope.pageId));
  } catch {
    /* ignore */
  }
}

/**
 * Claim a legacy page-keyed draft for the current (authorised) scope. Writes
 * the scoped copy first and only removes the legacy key after a successful
 * write, so a storage failure cannot silently destroy the only recovery copy.
 */
export function migrateLegacyDraft(scope: DraftScope): DraftWriteResult {
  try {
    const raw = localStorage.getItem(keyFor(scope));
    if (raw) return { ok: true };
    const legacy = parse(localStorage.getItem(legacyKeyFor(scope.pageId)));
    if (!legacy) return { ok: true };
    const written = saveDraft(scope, legacy);
    if (!written.ok) return written;
    localStorage.removeItem(legacyKeyFor(scope.pageId));
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

/** JSONB responses may reorder keys, so compare documents structurally. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function draftEquals(draft: LocalDraft, title: string, doc: unknown): boolean {
  return draft.title === title && stableStringify(draft.doc) === stableStringify(doc);
}
