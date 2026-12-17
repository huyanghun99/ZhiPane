import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import {
  BookOpen, Check, ChevronDown, ChevronRight, Download, MoreHorizontal, Pencil, Plus, Search, Trash2
} from 'lucide-react';
import type { Space } from '../../types';

/**
 * Compact space switcher shared by the knowledge sidebar and the breadcrumb.
 * It never loads data itself: the caller owns the space list, CRUD and routing.
 * The popover is portalled to `body` so an overflow-hidden/scrolling sidebar
 * cannot clip it.
 */
export function SpacePicker({
  spaces, current, onPick, onCreate, onRename, onDelete, onExport,
  extra, suffix, variant = 'sidebar', open: controlledOpen, onOpenChange
}: {
  spaces: Space[];
  current: Space | null;
  onPick: (space: Space) => void;
  onCreate?: () => void;
  onRename?: (space: Space) => void;
  onDelete?: (space: Space) => void;
  onExport?: (space: Space) => void;
  /** Footer slot for host-specific actions (e.g. knowledge-base settings). */
  extra?: ReactNode;
  /** Host-specific badge shown next to the current space (e.g. page count). */
  suffix?: ReactNode;
  variant?: 'sidebar' | 'compact';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = controlledOpen ?? internalOpen;
  const setOpen = useCallback((next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  }, [controlledOpen, onOpenChange]);

  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const [menuFor, setMenuFor] = useState<{ space: Space; top: number; left: number } | null>(null);

  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const width = variant === 'compact' ? 264 : 280;
  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return q ? spaces.filter((s) => (s.name ?? '').toLocaleLowerCase().includes(q)) : spaces;
  }, [spaces, query]);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const maxHeight = Math.min(380, window.innerHeight - 16);
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
    let top = rect.bottom + 6;
    if (top + maxHeight > window.innerHeight && rect.top > maxHeight + 6) top = rect.top - maxHeight - 6;
    setPos({ top: Math.max(8, top), left });
  }, [width]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [isOpen, place]);

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setActive(0);
    setMenuFor(null);
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, setOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t) || popRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [isOpen, setOpen]);

  const choose = (s: Space) => {
    if (s.id === current?.id) { setOpen(false); return; }
    setOpen(false);
    onPick(s);
  };

  const onSearchKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, filtered.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); const s = filtered[Math.min(active, filtered.length - 1)]; if (s) choose(s); }
    else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
  };

  const openMenu = (e: ReactMouseEvent<HTMLButtonElement>, s: Space) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    setMenuFor((prev) => prev?.space.id === s.id ? null : {
      space: s,
      top: Math.min(r.bottom + 4, window.innerHeight - 132),
      left: Math.min(r.left, window.innerWidth - 176)
    });
  };

  const hasActions = !!(onRename || onExport || onDelete);
  const actionsFor = (s: Space) => {
    const out: { label: string; icon: typeof Pencil; run: () => void; danger?: boolean }[] = [];
    if (onRename) out.push({ label: '重命名', icon: Pencil, run: () => onRename(s) });
    if (onExport) out.push({ label: '导出 Markdown', icon: Download, run: () => onExport(s) });
    if (onDelete) out.push({ label: '删除空间', icon: Trash2, danger: true, run: () => onDelete(s) });
    return out;
  };

  return (
    <span ref={triggerRef} className={`space-picker space-picker-${variant}${isOpen ? ' open' : ''}`}>
      <button
        type="button"
        className={variant === 'sidebar'
          ? `sb-space-trigger${current ? ' active' : ''}`
          : `crumb-arrow space-trigger-compact${isOpen ? ' open' : ''}`}
        title={variant === 'compact' ? '切换空间' : current?.name ?? '选择空间'}
        aria-label={variant === 'compact' ? '切换空间' : undefined}
        aria-expanded={isOpen}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen(!isOpen)}
      >
        {variant === 'sidebar' && (
          <>
            <BookOpen size={14} />
            <span className="sb-link-title">{current?.name ?? '选择空间'}</span>
            {suffix}
            <ChevronDown size={13} className="space-picker-caret" />
          </>
        )}
        {variant === 'compact' && <ChevronRight size={12} className={isOpen ? 'open' : ''} />}
      </button>

      {isOpen && createPortal(
        <div
          ref={popRef}
          className={`space-pop${variant === 'compact' ? ' space-pop-compact' : ''}`}
          style={{ top: pos.top, left: pos.left, width }}
          role="dialog"
          aria-label="切换空间"
        >
          <div className="space-pop-search">
            <Search size={13} />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActive(0); }}
              onKeyDown={onSearchKey}
              placeholder="搜索空间…"
              aria-label="搜索空间"
            />
          </div>
          <div className="space-pop-list" role="listbox" aria-label="空间列表">
            {filtered.map((s, i) => (
              <div key={s.id} className={`space-pop-row${i === active ? ' focused' : ''}${s.id === current?.id ? ' active' : ''}`}>
                <button
                  type="button"
                  className="space-pop-item"
                  role="option"
                  aria-selected={s.id === current?.id}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(s)}
                >
                  <BookOpen size={13} />
                  <span className="space-pop-name">{s.name}</span>
                  {s.id === current?.id && <Check size={13} aria-label="当前空间" />}
                </button>
                {hasActions && (
                  <button type="button" className="space-pop-more" title={`${s.name} 的操作`} aria-label={`${s.name} 的操作`}
                    onMouseDown={(e) => e.preventDefault()} onClick={(e) => openMenu(e, s)}>
                    <MoreHorizontal size={13} />
                  </button>
                )}
              </div>
            ))}
            {filtered.length === 0 && <div className="space-pop-empty">没有匹配的空间</div>}
          </div>
          {(onCreate || extra) && (
            <div className="space-pop-foot">
              {onCreate && (
                <button type="button" className="space-pop-item" onClick={() => { setOpen(false); onCreate(); }}>
                  <Plus size={13} /> 新建空间
                </button>
              )}
              {extra}
            </div>
          )}
        </div>,
        document.body
      )}

      {isOpen && menuFor && hasActions && createPortal(
        <div ref={menuRef} className="space-action-pop" style={{ top: menuFor.top, left: menuFor.left }} role="menu">
          {actionsFor(menuFor.space).map((a) => (
            <button
              key={a.label}
              type="button"
              role="menuitem"
              className={`space-pop-item${a.danger ? ' danger' : ''}`}
              onClick={() => { setMenuFor(null); setOpen(false); a.run(); }}
            >
              <a.icon size={13} /> {a.label}
            </button>
          ))}
        </div>,
        document.body
      )}
    </span>
  );
}
