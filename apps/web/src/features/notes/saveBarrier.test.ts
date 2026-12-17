import { describe, expect, it, vi } from 'vitest';
import type { PMNode } from '../../editor/prosemirror';
import { SaveBarrier, canReuseSavedSnapshot, ensureSaved } from './saveBarrier';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

type Page = { contentJson: PMNode; contentVersion: number };

function doc(anchor: string | null, text = '待办'): PMNode {
  return {
    type: 'doc',
    content: [{ type: 'taskList', content: [{
      type: 'taskItem',
      attrs: { checked: false, ...(anchor ? { sourceBlockId: anchor } : {}) },
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }]
    }] }]
  };
}
const page = (d: PMNode, version: number): Page => ({ contentJson: d, contentVersion: version });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('SaveBarrier', () => {
  it('serialises work and does not let a failure poison the tail', async () => {
    const barrier = new SaveBarrier();
    const first = deferred<string>();
    const order: string[] = [];
    const p1 = barrier.run(async () => { order.push('first:start'); const v = await first.promise; order.push('first:end'); return v; });
    const p2 = barrier.run(async () => { order.push('second'); return 'b'; });
    await Promise.resolve();
    expect(order).toEqual(['first:start']);
    first.resolve('a');
    expect(await p1).toBe('a');
    expect(await p2).toBe('b');
    expect(order).toEqual(['first:start', 'first:end', 'second']);

    await expect(barrier.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await barrier.run(async () => 'ok')).toBe('ok');
  });
});

describe('canReuseSavedSnapshot', () => {
  it('only accepts a saved snapshot containing the requested anchor', () => {
    expect(canReuseSavedSnapshot(doc(A), A)).toBe(true);
    expect(canReuseSavedSnapshot(doc(A), B)).toBe(false);
    expect(canReuseSavedSnapshot(null, A)).toBe(false);
    expect(canReuseSavedSnapshot(doc(A), '')).toBe(false);
  });
});

describe('ensureSaved', () => {
  it('propagates a failed in-flight save without starting another one', async () => {
    const barrier = new SaveBarrier();
    const failed = deferred<Page>();
    const save = vi.fn(async () => page(doc(A), 2));
    const result = ensureSaved(barrier, {
      anchor: A,
      pending: () => failed.promise,
      savedSnapshot: () => doc(A),
      currentDoc: () => doc(A),
      savedPageDoc: (p) => p.contentJson,
      save
    });
    failed.reject(new Error('save failed'));
    await expect(result).rejects.toThrow('save failed');
    expect(save).not.toHaveBeenCalled();
  });

  it('waits for an older save, then saves a body containing a newly added anchor', async () => {
    const barrier = new SaveBarrier();
    const old = deferred<Page>();
    let current = page(doc(null), 1);
    const save = vi.fn(async () => {
      current = page(doc(A), 2);
      return current;
    });
    const result = ensureSaved(barrier, {
      anchor: A,
      pending: () => old.promise,
      savedSnapshot: () => doc(null),
      currentDoc: () => current.contentJson,
      savedPageDoc: (p) => p.contentJson,
      save
    });
    // The user adds the anchor while the older save is still in flight.
    current = page(doc(A), 1);
    old.resolve(page(doc(null), 1));
    const saved = await result;
    expect(saved.contentVersion).toBe(2);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('reuses a successful in-flight response that already contains the anchor', async () => {
    const barrier = new SaveBarrier();
    const done = Promise.resolve(page(doc(A), 5));
    const save = vi.fn(async () => page(doc(A), 6));
    const saved = await ensureSaved(barrier, {
      anchor: A,
      pending: () => done,
      savedSnapshot: () => doc(A),
      currentDoc: () => doc(A),
      savedPageDoc: (p) => p.contentJson,
      save
    });
    expect(saved.contentVersion).toBe(5);
    expect(save).not.toHaveBeenCalled();
  });

  it('uses a known clean page without sending a save', async () => {
    const barrier = new SaveBarrier();
    const clean = page(doc(A), 7);
    const save = vi.fn(async () => page(doc(A), 8));
    const saved = await ensureSaved(barrier, {
      anchor: A,
      pending: () => null,
      savedSnapshot: () => null,
      currentDoc: () => doc(A),
      savedPageDoc: (p) => p.contentJson,
      cleanPage: () => clean,
      save
    });
    expect(saved).toBe(clean);
    expect(save).not.toHaveBeenCalled();
  });

  it('rejects when the anchor is absent from the current body or the saved response', async () => {
    const barrier = new SaveBarrier();
    const missing = ensureSaved(barrier, {
      anchor: A,
      pending: () => null,
      savedSnapshot: () => null,
      currentDoc: () => doc(B),
      savedPageDoc: (p) => p.contentJson,
      save: async () => page(doc(B), 2)
    });
    await expect(missing).rejects.toThrow('目标待办已不在当前正文中');

    const save = vi.fn(async () => page(doc(B), 3));
    await expect(ensureSaved(barrier, {
      anchor: A,
      pending: () => null,
      savedSnapshot: () => null,
      currentDoc: () => doc(A),
      savedPageDoc: (p) => p.contentJson,
      save
    })).rejects.toThrow('保存后的正文不包含目标待办');
    expect(save).toHaveBeenCalledTimes(1);
  });
});
