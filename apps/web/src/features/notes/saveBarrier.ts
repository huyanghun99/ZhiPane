import type { PMNode } from '../../editor/prosemirror';
import { findTaskItemBySourceId } from '../../editor/taskItemSource';

/**
 * Wait/serialise policy for operations that must only run against a saved
 * note version. It deliberately does not own editor state, drafts or toasts.
 */

export class SaveBarrier {
  private tail: Promise<unknown> = Promise.resolve();

  /** Run `task` after all previous barrier work, sharing one failure-safe tail. */
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/** Whether the exact snapshot that was sent already contains the anchor. */
export function canReuseSavedSnapshot(snapshot: PMNode | null | undefined, anchor: string): boolean {
  return !!snapshot && !!anchor && !!findTaskItemBySourceId(snapshot, anchor);
}

export interface EnsureSavedOptions<T> {
  anchor: string;
  /** Promise of the currently in-flight ordinary save, if any. */
  pending: () => Promise<T> | null;
  /** Snapshot sent by that save (may be stale if the user kept typing). */
  savedSnapshot: () => PMNode | null;
  /** Latest in-memory document, including edits made during the save. */
  currentDoc: () => PMNode;
  /** Extract the persisted body from a successful response. */
  savedPageDoc: (page: T) => PMNode;
  /** A page known to be persisted and current, for the no-op fast path. */
  cleanPage?: () => T | null;
  /** Reuse the existing save pipeline; must send `currentDoc()`. */
  save: () => Promise<T>;
}

/**
 * Wait for an in-flight save, then save exactly once more if the anchor was
 * not part of the last successful response. Rejects on save failure and never
 * reports success for a body that lacks the requested anchor.
 */
export async function ensureSaved<T>(barrier: SaveBarrier, options: EnsureSavedOptions<T>): Promise<T> {
  return barrier.run(async () => {
    const { anchor } = options;
    if (!anchor) throw new Error('缺少来源锚点');

    const pending = options.pending();
    if (pending) {
      const response = await pending;
      if (findTaskItemBySourceId(options.savedPageDoc(response), anchor)) return response;
      // The response predates the anchor: fall through and save the newer body.
    } else if (options.cleanPage) {
      const clean = options.cleanPage();
      if (clean && findTaskItemBySourceId(options.savedPageDoc(clean), anchor)) return clean;
    }

    if (!findTaskItemBySourceId(options.currentDoc(), anchor)) {
      throw new Error('目标待办已不在当前正文中');
    }
    const saved = await options.save();
    if (!findTaskItemBySourceId(options.savedPageDoc(saved), anchor)) {
      throw new Error('保存后的正文不包含目标待办');
    }
    return saved;
  });
}
