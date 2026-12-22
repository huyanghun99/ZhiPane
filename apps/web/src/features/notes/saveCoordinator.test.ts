import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PMNode } from '../../editor/prosemirror';
import type { PageDetail } from '../../types';

const { putMock } = vi.hoisted(() => ({ putMock: vi.fn() }));
vi.mock('../../api', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    data: unknown;
    constructor(message: string, status: number, data: unknown) {
      super(message);
      this.status = status;
      this.data = data;
    }
  },
  put: (...args: unknown[]) => putMock(...args)
}));

import { pageSaveCoordinator } from './saveCoordinator';
import { loadDraft, type DraftScope } from '../../editor/draft';

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(key: string) { return this.data.get(key) ?? null; }
  setItem(key: string, value: string) { this.data.set(key, String(value)); }
  removeItem(key: string) { this.data.delete(key); }
  clear() { this.data.clear(); }
}

function doc(text: string): PMNode {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type Call = {
  path: string;
  body: { contentJson: PMNode; title: string; contentVersion: number; autosave: boolean };
  headers: Record<string, string>;
} & ReturnType<typeof deferred<{ page: PageDetail }>>;

let calls: Call[] = [];
const pageId = '11111111-1111-4111-8111-111111111111';
const scope: DraftScope = { userId: 'u1', workspaceId: 'w1', pageId };

function page(version: number, d: PMNode, title = 't'): PageDetail {
  return {
    id: pageId, title, contentJson: d, textContent: '',
    contentVersion: version, llmProcessStatus: 'pending'
  };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new MemoryStorage());
  pageSaveCoordinator.reset();
  calls = [];
  putMock.mockImplementation((path: string, body: Call['body'], init: { headers: Record<string, string> }) => {
    const d = deferred<{ page: PageDetail }>();
    calls.push({ path, body, headers: init.headers, ...d });
    return d.promise;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('pageSaveCoordinator', () => {
  it('serialises same-page saves and re-sends the newest buffer after an older response', async () => {
    const d1 = doc('one');
    const d2 = doc('two');
    const d3 = doc('three');
    pageSaveCoordinator.register({ pageId, sessionId: 's1', scope, title: 't1', doc: d1, contentVersion: 1 });
    pageSaveCoordinator.updateBuffer(pageId, 's1', { title: 't2', doc: d2 });

    const result = pageSaveCoordinator.save(pageId, 's1', { autosave: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.contentVersion).toBe(1);
    expect(calls[0].body.contentJson).toEqual(d2);
    expect(calls[0].headers['X-Zhipane-Page-Session']).toBe('s1');

    // Editing during the in-flight save must not be lost.
    pageSaveCoordinator.updateBuffer(pageId, 's1', { title: 't3', doc: d3 });
    expect(pageSaveCoordinator.getStatus(pageId).dirty).toBe(true);

    calls[0].resolve({ page: page(2, d2, 't2') });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body.contentVersion).toBe(2);
    expect(calls[1].body.contentJson).toEqual(d3);
    expect(pageSaveCoordinator.getStatus(pageId).dirty).toBe(true);

    calls[1].resolve({ page: page(3, d3, 't3') });
    await result;
    expect(pageSaveCoordinator.getStatus(pageId)).toMatchObject({ dirty: false, version: 3, state: 'saved' });
  });

  it('rejects a save from a stale session and ignores its late response', async () => {
    const d1 = doc('one');
    pageSaveCoordinator.register({ pageId, sessionId: 's1', scope, title: 't1', doc: d1, contentVersion: 5 });
    pageSaveCoordinator.updateBuffer(pageId, 's1', { doc: doc('edited') });
    const old = pageSaveCoordinator.save(pageId, 's1', { autosave: false });

    // Simulate remount: a new session adopts a newer trusted server version.
    pageSaveCoordinator.register({ pageId, sessionId: 's2', scope, title: 'fresh', doc: doc('fresh'), contentVersion: 9 });
    await expect(pageSaveCoordinator.save(pageId, 's1', { autosave: false })).rejects.toThrow('会话已切换');

    calls[0].resolve({ page: page(6, doc('edited'), 't1') });
    await old.catch(() => undefined);
    expect(pageSaveCoordinator.getStatus(pageId).version).toBe(9);
    expect(pageSaveCoordinator.getStatus(pageId).dirty).toBe(false);
  });

  it('adopts a newer confirmed version from an old session without replacing the new body', async () => {
    pageSaveCoordinator.register({ pageId, sessionId: 's1', scope, title: 't1', doc: doc('old'), contentVersion: 1 });
    pageSaveCoordinator.updateBuffer(pageId, 's1', { doc: doc('edited') });
    const old = pageSaveCoordinator.save(pageId, 's1', { autosave: false });

    pageSaveCoordinator.register({ pageId, sessionId: 's2', scope, title: 'fresh', doc: doc('fresh'), contentVersion: 2 });
    calls[0].resolve({ page: page(7, doc('edited'), 't1') });
    await old.catch(() => undefined);

    expect(pageSaveCoordinator.getStatus(pageId).version).toBe(7);
    expect(pageSaveCoordinator.getStatus(pageId).dirty).toBe(false);
    expect(pageSaveCoordinator.currentDoc(pageId)).toEqual(doc('fresh'));
  });

  it('leavePage writes the latest buffer to the right draft before scheduling a keepalive save', async () => {
    const d1 = doc('one');
    const d2 = doc('leave');
    pageSaveCoordinator.register({ pageId, sessionId: 's1', scope, title: 't1', doc: d1, contentVersion: 1 });
    pageSaveCoordinator.updateBuffer(pageId, 's1', { doc: d2 });
    pageSaveCoordinator.leavePage(pageId);

    expect(loadDraft(scope)?.draft.doc).toEqual(d2);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.contentJson).toEqual(d2);
    expect(calls[0].body.autosave).toBe(false);
    calls[0].resolve({ page: page(2, d2, 't1') });
    await Promise.resolve();
  });
});
