import { ApiError, put } from '../../api';
import { extractText, type PMNode } from '../../editor/prosemirror';
import { saveDraft, clearDraft, stableStringify, type DraftScope, type LocalDraft } from '../../editor/draft';
import type { PageDetail } from '../../types';

/**
 * Page-scoped save coordinator.
 *
 * This module owns the in-flight request, the trusted content version and the
 * latest in-memory buffer for every page. It lives outside React so unmounting
 * the editor (switching notes / modules / history navigation) never discards
 * queued work. Every callback carries an explicit pageId + sessionId; a late
 * response for page A can therefore never repaint page B.
 */

export interface BufferSnapshot {
  title: string;
  doc: PMNode;
  textContent: string;
}

export interface SentSnapshot extends BufferSnapshot {
  pageId: string;
  sessionId: string;
  contentVersion: number;
  autosave: boolean;
  keepalive: boolean;
}

export interface SaveResult {
  page: PageDetail;
  pageId: string;
  sessionId: string;
  snapshot: SentSnapshot;
}

export type PageSaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict';

export interface PageSaveStatus {
  pageId: string;
  sessionId: string;
  state: PageSaveState;
  dirty: boolean;
  version: number;
  error: ApiError | null;
  pending: boolean;
}

export interface DraftFailure {
  scope: DraftScope;
  draft: LocalDraft;
  error?: unknown;
  at: number;
}

export interface RegisterOptions {
  pageId: string;
  sessionId: string;
  scope: DraftScope;
  title: string;
  doc: PMNode;
  contentVersion: number;
}

export interface SaveOptions {
  autosave: boolean;
  keepalive?: boolean;
}

interface Baseline {
  version: number;
  title: string;
  doc: PMNode;
}

interface PageState {
  pageId: string;
  sessionId: string;
  scope: DraftScope;
  latest: BufferSnapshot;
  baseline: Baseline;
  dirty: boolean;
  queued: boolean;
  paused: boolean;
  latestAutosave?: boolean;
  latestKeepalive?: boolean;
  inFlight: Promise<SaveResult> | null;
  sent: SentSnapshot | null;
  lastResult: SaveResult | null;
  lastError: ApiError | Error | null;
  tail: Promise<SaveResult> | null;
  saveTimer: ReturnType<typeof setTimeout> | null;
  draftTimer: ReturnType<typeof setTimeout> | null;
}

const AUTOSAVE_DELAY_MS = 2000;
const DRAFT_DELAY_MS = 400;

function sameBuffer(a: BufferSnapshot, b: Baseline): boolean {
  return a.title === b.title && stableStringify(a.doc) === stableStringify(b.doc);
}

function isConflict(err: unknown): boolean {
  const e = err as ApiError | undefined;
  return !!e && (e.status === 409 || (e.message ?? '').includes('conflict') || (e.message ?? '').includes('Version'));
}

function asApiError(err: unknown): ApiError | Error {
  return err instanceof Error ? err as ApiError | Error : new Error(String(err));
}

class PageSaveCoordinator {
  private pages = new Map<string, PageState>();
  private listeners = new Set<() => void>();
  private savedListeners = new Set<(res: SaveResult) => void>();
  private draftListeners = new Set<(failure: DraftFailure) => void>();

  /** Subscribe to any status change. Stable identity for useSyncExternalStore. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Successful saves (including autosave and leave-page flushes). */
  onSaved(listener: (res: SaveResult) => void): () => void {
    this.savedListeners.add(listener);
    return () => { this.savedListeners.delete(listener); };
  }

  onDraftFailure(listener: (failure: DraftFailure) => void): () => void {
    this.draftListeners.add(listener);
    return () => { this.draftListeners.delete(listener); };
  }

  /** Drop page state (e.g. on logout). Pending HTTP requests are not cancelled. */
  reset(pageId?: string): void {
    const clear = (st: PageState) => {
      this.clearTimer(st, 'saveTimer');
      this.clearTimer(st, 'draftTimer');
    };
    if (pageId) {
      const st = this.state(pageId);
      if (st) clear(st);
      this.pages.delete(pageId);
    } else {
      for (const st of this.pages.values()) clear(st);
      this.pages.clear();
    }
    this.emit();
  }

  /** Adopt a server version from a conflict decision without replacing the buffer. */
  adoptServerVersion(pageId: string, sessionId: string, version: number): void {
    const st = this.state(pageId);
    if (!st || st.sessionId !== sessionId || version <= st.baseline.version) return;
    st.baseline.version = version;
    this.emit();
  }

  private emit() {
    this.listeners.forEach((l) => l());
  }

  private state(pageId: string): PageState | null {
    return this.pages.get(pageId) ?? null;
  }

  /** The buffer still owned by a page, used when navigating back to it. */
  getPendingBuffer(pageId: string): BufferSnapshot | null {
    const st = this.state(pageId);
    return st && (st.dirty || st.queued) ? { ...st.latest } : null;
  }

  /**
   * Attach an editor session to a page. Queued work from a previous session is
   * preserved: register never clears inFlight / queued / tail.
   */
  register(opts: RegisterOptions): void {
    const buffer: BufferSnapshot = {
      title: opts.title,
      doc: opts.doc,
      textContent: extractText(opts.doc)
    };
    const baseline: Baseline = { version: opts.contentVersion, title: opts.title, doc: opts.doc };
    let st = this.state(opts.pageId);
    if (!st) {
      st = {
        pageId: opts.pageId, sessionId: opts.sessionId, scope: opts.scope,
        latest: buffer, baseline, dirty: false, queued: false, paused: false,
        inFlight: null, sent: null, lastResult: null, lastError: null, tail: null,
        saveTimer: null, draftTimer: null
      };
      this.pages.set(opts.pageId, st);
    } else {
      // A new session owns the display state from now on. The in-flight
      // promise/tail are kept so its work still settles, but its late response
      // is ignored by applySuccess (sessionId no longer matches).
      st.sessionId = opts.sessionId;
      st.scope = opts.scope;
      st.latest = buffer;
      st.baseline = baseline;
      st.dirty = false;
      st.paused = false;
      st.lastError = null;
    }
    this.emit();
  }

  /** Record the newest buffer. All save paths read from this single source. */
  updateBuffer(pageId: string, sessionId: string, patch: { title?: string; doc?: PMNode }): void {
    const st = this.state(pageId);
    if (!st || st.sessionId !== sessionId) return;
    if (patch.title !== undefined) st.latest.title = patch.title;
    if (patch.doc !== undefined) {
      st.latest.doc = patch.doc;
      st.latest.textContent = extractText(patch.doc);
    }
    if (!sameBuffer(st.latest, st.baseline)) st.dirty = true;
    // An edit made while a save is in flight must be sent right after that
    // response confirms its version — not after the debounce timer expires.
    if (st.inFlight && st.dirty) st.queued = true;
    st.lastError = null;
    st.paused = false;
    this.scheduleDraft(st);
    this.scheduleAutosave(st);
    this.emit();
  }

  /** Defer autosave after a conflict decision without blocking manual saves. */
  pauseAutosave(pageId: string, paused: boolean): void {
    const st = this.state(pageId);
    if (!st) return;
    st.paused = paused;
    if (paused) this.clearTimer(st, 'saveTimer');
    this.emit();
  }

  /** A fresh, trusted version from the server replaces the display buffer. */
  setBaseline(pageId: string, sessionId: string, page: PageDetail): void {
    const st = this.state(pageId);
    if (!st || page.id !== pageId) return;
    if (page.contentVersion < st.baseline.version) return;
    st.sessionId = sessionId;
    st.baseline = {
      version: page.contentVersion,
      title: page.title,
      doc: (page.contentJson ?? { type: 'doc', content: [] }) as PMNode
    };
    st.latest = { ...st.baseline, textContent: extractText(st.baseline.doc) };
    st.dirty = false;
    st.queued = false;
    st.paused = false;
    st.lastError = null;
    this.clearTimer(st, 'saveTimer');
    this.clearTimer(st, 'draftTimer');
    clearDraft(st.scope);
    this.emit();
  }

  getStatus(pageId: string): PageSaveStatus {
    const st = this.state(pageId);
    if (!st) {
      return { pageId, sessionId: '', state: 'idle', dirty: false, version: 0, error: null, pending: false };
    }
    const state: PageSaveState = st.lastError
      ? (isConflict(st.lastError) ? 'conflict' : 'error')
      : st.inFlight || st.queued ? 'saving'
        : st.dirty ? 'dirty' : 'saved';
    return {
      pageId,
      sessionId: st.sessionId,
      state,
      dirty: st.dirty,
      version: st.baseline.version,
      error: st.lastError as ApiError | null,
      pending: !!st.inFlight
    };
  }

  /** Compact, stable snapshot for React's useSyncExternalStore. */
  statusKey(pageId: string): string {
    const s = this.getStatus(pageId);
    return `${s.state}|${s.dirty}|${s.version}|${s.error?.message ?? ''}`;
  }

  pending(pageId: string): Promise<SaveResult> | null {
    return this.state(pageId)?.inFlight ?? null;
  }

  sentDoc(pageId: string): PMNode | null {
    return this.state(pageId)?.sent?.doc ?? null;
  }

  currentDoc(pageId: string): PMNode | null {
    return this.state(pageId)?.latest.doc ?? null;
  }

  /** A known-persisted page for the no-op fast path in ensureSaved. */
  cleanPage(pageId: string): SaveResult | null {
    const st = this.state(pageId);
    if (!st || st.dirty || st.inFlight || st.queued) return null;
    return {
      page: {
        id: pageId,
        title: st.baseline.title,
        contentJson: st.baseline.doc,
        textContent: extractText(st.baseline.doc),
        contentVersion: st.baseline.version
      } as PageDetail,
      pageId,
      sessionId: st.sessionId,
      snapshot: {
        ...st.baseline, textContent: extractText(st.baseline.doc), pageId,
        sessionId: st.sessionId, contentVersion: st.baseline.version,
        autosave: false, keepalive: false
      }
    };
  }

  /** Enqueue a save for the page's latest buffer. Same-page calls serialise. */
  save(pageId: string, sessionId: string, options: SaveOptions): Promise<SaveResult> {
    const st = this.state(pageId);
    if (!st) return Promise.reject(new Error('未选择页面'));
    if (st.sessionId !== sessionId) {
      return Promise.reject(new Error('页面会话已切换，保存已取消'));
    }
    this.clearTimer(st, 'saveTimer');
    st.latestAutosave = options.autosave;
    st.latestKeepalive = options.keepalive ?? false;
    st.queued = true;
    return this.drain(pageId);
  }

  private drain(pageId: string): Promise<SaveResult> {
    const st = this.state(pageId);
    if (!st) return Promise.reject(new Error('未选择页面'));
    if (st.tail) return st.tail;

    st.tail = (async () => {
      while (st.queued || st.inFlight) {
        if (st.inFlight) {
          await st.inFlight.catch(() => undefined);
          continue;
        }
        st.queued = false;
        // An edit may have been reverted to the saved body while the request
        // was in flight; no need for a redundant round trip.
        if (!st.dirty && st.sent) continue;
        const snapshot: SentSnapshot = {
          ...st.latest,
          pageId,
          sessionId: st.sessionId,
          contentVersion: st.baseline.version,
          autosave: st.latestAutosave ?? false,
          keepalive: st.latestKeepalive ?? false
        };
        st.latestAutosave = undefined;
        st.latestKeepalive = undefined;
        st.sent = snapshot;
        const request = this.send(snapshot)
          .then((res) => { this.applySuccess(st, res); return res; })
          .catch((err: unknown) => {
            this.applyFailure(st, err);
            throw err;
          });
        st.inFlight = request;
        try {
          st.lastResult = await request;
          st.lastError = null;
        } catch (err) {
          st.lastError = asApiError(err);
        } finally {
          st.inFlight = null;
        }
      }
      st.tail = null;
      if (st.lastError) throw st.lastError;
      return st.lastResult as SaveResult;
    })();
    return st.tail;
  }

  private send(snapshot: SentSnapshot): Promise<SaveResult> {
    return put<{ page: PageDetail }>(`/api/pages/${snapshot.pageId}`, {
      title: snapshot.title,
      contentJson: snapshot.doc,
      textContent: snapshot.textContent,
      contentVersion: snapshot.contentVersion,
      autosave: snapshot.autosave
    }, {
      keepalive: snapshot.keepalive,
      headers: { 'X-Zhipane-Page-Session': snapshot.sessionId }
    }).then((res) => {
      if (res.page?.id !== snapshot.pageId) {
        throw new Error('服务器返回的页面与请求不一致');
      }
      return { page: res.page, pageId: snapshot.pageId, sessionId: snapshot.sessionId, snapshot };
    });
  }

  private applySuccess(st: PageState, res: SaveResult): void {
    if (res.sessionId !== st.sessionId) {
      // A late response from a previous session must not repaint the new
      // page's body, but its confirmed version is still trustworthy.
      if (res.page.contentVersion > st.baseline.version) {
        st.baseline.version = res.page.contentVersion;
        this.emit();
      }
      return;
    }
    st.lastError = null;
    if (res.page.contentVersion >= st.baseline.version) {
      st.baseline = {
        version: res.page.contentVersion,
        title: res.page.title,
        doc: (res.page.contentJson ?? { type: 'doc', content: [] }) as PMNode
      };
    }
    st.dirty = !sameBuffer(st.latest, st.baseline);
    if (st.dirty) {
      this.scheduleDraft(st);
    } else {
      this.clearTimer(st, 'draftTimer');
      clearDraft(st.scope);
    }
    this.savedListeners.forEach((l) => l(res));
    this.emit();
  }

  private applyFailure(st: PageState, err: unknown): void {
    st.lastError = asApiError(err);
    // The buffer stays dirty and the local draft is the recovery path.
    this.persistDraft(st);
    this.emit();
  }

  private scheduleAutosave(st: PageState): void {
    if (st.paused || !st.dirty) return;
    this.clearTimer(st, 'saveTimer');
    st.saveTimer = setTimeout(() => {
      st.saveTimer = null;
      if (!st.dirty || st.paused) return;
      st.latestAutosave = true;
      st.latestKeepalive = false;
      void this.save(st.pageId, st.sessionId, { autosave: true }).catch(() => { /* surfaced via status */ });
    }, AUTOSAVE_DELAY_MS);
  }

  private scheduleDraft(st: PageState): void {
    this.clearTimer(st, 'draftTimer');
    st.draftTimer = setTimeout(() => {
      st.draftTimer = null;
      this.persistDraft(st);
    }, DRAFT_DELAY_MS);
  }

  private clearTimer(st: PageState, key: 'saveTimer' | 'draftTimer'): void {
    if (st[key]) {
      clearTimeout(st[key]);
      st[key] = null;
    }
  }

  private persistDraft(st: PageState): void {
    const draft: LocalDraft = {
      title: st.latest.title,
      doc: st.latest.doc,
      savedAt: Date.now()
    };
    const result = saveDraft(st.scope, draft);
    if (!result.ok) {
      const failure: DraftFailure = { scope: st.scope, draft, error: result.error, at: Date.now() };
      this.draftListeners.forEach((l) => l(failure));
    }
  }

  /**
   * Called on explicit leave-page paths BEFORE React unmounts the editor.
   * Persists the latest buffer synchronously, then schedules a server save.
   * It takes the pageId explicitly — no ref that may already point elsewhere.
   */
  leavePage(pageId: string): void {
    const st = this.state(pageId);
    if (!st) return;
    this.clearTimer(st, 'saveTimer');
    this.clearTimer(st, 'draftTimer');
    if (st.dirty) this.persistDraft(st);
    if (st.dirty || st.queued || st.inFlight) {
      st.latestAutosave = false;
      st.latestKeepalive = true;
      void this.save(pageId, st.sessionId, { autosave: false, keepalive: true }).catch(() => { /* status + draft cover it */ });
    }
  }

  /** Best-effort keepalive flush for hard unload / tab close. */
  flushAllKeepalive(): void {
    for (const st of this.pages.values()) {
      if (!st.dirty && !st.queued && !st.inFlight) continue;
      if (st.dirty) this.persistDraft(st);
      if (!st.inFlight) {
        st.latestAutosave = false;
        st.latestKeepalive = true;
        void this.save(st.pageId, st.sessionId, { autosave: false, keepalive: true }).catch(() => { /* draft remains */ });
      }
    }
  }

  retryDraft(failure: DraftFailure): boolean {
    return saveDraft(failure.scope, failure.draft).ok;
  }
}

export const pageSaveCoordinator = new PageSaveCoordinator();
