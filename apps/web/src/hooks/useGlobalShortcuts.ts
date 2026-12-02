import { useEffect } from 'react';

/**
 * Shell-level keyboard shortcuts and browser tab title.
 * Extracted from ShellLayout so routing/layout concerns stay separate.
 */
export function useGlobalShortcuts({
  onPalette, onNewNote, onShortcuts, canNewNote, pageId, pageTitle
}: {
  onPalette: () => void;
  onNewNote: () => void;
  onShortcuts: () => void;
  canNewNote: boolean;
  pageId: string | null;
  pageTitle?: string;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (mod && k === 'k') {
        const sel = window.getSelection();
        const inEditor = !!sel && !sel.isCollapsed && !!sel.anchorNode &&
          !!(sel.anchorNode.nodeType === 1
            ? (sel.anchorNode as Element)
            : sel.anchorNode.parentElement)?.closest('.ProseMirror');
        if (inEditor) return; // editor's Mod-k opens the link editor
        e.preventDefault();
        onPalette();
      } else if (mod && k === 'n' && e.shiftKey) {
        e.preventDefault();
        if (canNewNote) onNewNote();
      } else if (mod && k === 'p') {
        e.preventDefault();
        onPalette();
      } else if (e.key === '?' && !mod) {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable || !!t.closest('.ProseMirror'))) return;
        e.preventDefault();
        onShortcuts();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onPalette, onNewNote, onShortcuts, canNewNote]);

  useEffect(() => {
    document.title = pageId
      ? (pageTitle ? `${pageTitle} - ZhiPane` : 'ZhiPane')
      : 'ZhiPane';
  }, [pageId, pageTitle]);
}
