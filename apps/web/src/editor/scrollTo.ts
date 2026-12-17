// Bridges panel clicks to the editor. Text targets (RAG citations) and block
// anchors (task → note) are deliberately separate: neither consumes the other.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BlockScrollTarget {
  pageId: string;
  blockId: string;
}

let pendingText: string | null = null;
let pendingBlock: BlockScrollTarget | null = null;

export function setPendingScroll(text: string): void {
  pendingText = text;
}

export function consumePendingScroll(): string | null {
  const t = pendingText;
  pendingText = null;
  return t;
}

/** Bind a block target to the page it belongs to before navigating. */
export function setBlockScroll(pageId: string, blockId: string): void {
  if (!pageId || !isUuid(blockId)) return;
  pendingBlock = { pageId, blockId };
}

/** Returns a pending anchor only for the page that requested it. */
export function consumeBlockScroll(pageId: string): string | null {
  if (!pendingBlock || pendingBlock.pageId !== pageId) return null;
  const id = pendingBlock.blockId;
  pendingBlock = null;
  return id;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Parse `?blockId=<uuid>` defensively; ignore malformed/missing parameters. */
export function parseBlockTarget(search: string, expectedPageId?: string): BlockScrollTarget | null {
  try {
    const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
    const blockId = params.get('blockId');
    const pageId = expectedPageId;
    if (!isUuid(blockId) || !pageId) return null;
    return { pageId, blockId };
  } catch {
    return null;
  }
}

function flash(element: HTMLElement) {
  element.scrollIntoView({ behavior: 'smooth', block: 'center' });
  element.classList.add('ml-scroll-flash');
  window.setTimeout(() => element.classList.remove('ml-scroll-flash'), 1600);
}

/** Locate the exact todo by its stable anchor, never by its title. */
export function scrollEditorToBlock(root: HTMLElement | null, blockId: string): boolean {
  if (!root || !isUuid(blockId)) return false;
  const candidates = Array.from(root.querySelectorAll('[data-source-block-id]')) as HTMLElement[];
  const target = candidates.find((el) => el.getAttribute('data-source-block-id') === blockId);
  if (!target) return false;
  flash(target);
  return true;
}

/** Scroll the editor root to the first top-level block containing `text`. */
export function scrollEditorToText(root: HTMLElement | null, text: string): boolean {
  if (!root) return false;
  const norm = text.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!norm) return false;
  const needle = norm.slice(0, 80);
  const blocks = Array.from(root.querySelectorAll('.editor-content > *')) as HTMLElement[];
  for (const b of blocks) {
    const bt = (b.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (bt.includes(needle)) {
      flash(b);
      return true;
    }
  }
  return false;
}
