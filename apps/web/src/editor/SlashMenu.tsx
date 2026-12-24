import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  GROUP_LABELS, loadSlashFavorites, saveSlashFavorites, slashItemId,
  type SlashGroup, type SlashItem
} from './slash-command';

export interface SlashMenuRef {
  onKeyDown: (event: KeyboardEvent) => boolean;
}

type DisplayEntry = { item: SlashItem; group: SlashGroup | '__favorite__' };

export const SlashMenu = forwardRef<SlashMenuRef, { items: SlashItem[]; command: (item: SlashItem) => void }>(
  ({ items, command }, ref) => {
    const [favorites, setFavorites] = useState<string[]>(loadSlashFavorites);
    const [selected, setSelected] = useState(0);
    const listRef = useRef<HTMLDivElement>(null);

    const favSet = useMemo(() => new Set(favorites), [favorites]);
    // Favourites are surfaced first under a dedicated "常用" group so items
    // deep in the list (e.g. Draw.io) are reachable without scrolling.
    const display = useMemo<DisplayEntry[]>(() => {
      const favs: DisplayEntry[] = [];
      const rest: DisplayEntry[] = [];
      for (const item of items) {
        if (favSet.has(slashItemId(item))) favs.push({ item, group: '__favorite__' });
        else rest.push({ item, group: item.group });
      }
      return [...favs, ...rest];
    }, [items, favSet]);

    useEffect(() => setSelected(0), [display]);

    // Keep the highlighted row within the scroll viewport.
    useEffect(() => {
      const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${selected}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    }, [selected]);

    const toggleFavorite = (id: string) => {
      setFavorites((prev) => {
        const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
        saveSlashFavorites(next);
        return next;
      });
    };

    useImperativeHandle(ref, () => ({
      onKeyDown: (event: KeyboardEvent) => {
        if (display.length === 0) return false;
        if (event.key === 'ArrowUp') {
          setSelected((s) => (s + display.length - 1) % display.length);
          return true;
        }
        if (event.key === 'ArrowDown') {
          setSelected((s) => (s + 1) % display.length);
          return true;
        }
        if (event.key === 'Enter') {
          if (display[selected]) command(display[selected].item);
          return true;
        }
        return false;
      }
    }));

    if (display.length === 0) {
      return <div className="slash-menu"><div className="slash-empty">无匹配命令</div></div>;
    }

    let lastGroup: SlashGroup | '__favorite__' | null = null;

    return (
      <div className="slash-menu" ref={listRef}>
        {display.map((entry, i) => {
          const { item, group } = entry;
          const showHeader = group !== lastGroup;
          lastGroup = group;
          const id = slashItemId(item);
          const isFav = favSet.has(id);
          return (
            <div key={`${group}:${item.title}`}>
              {showHeader && <div className="slash-group">{group === '__favorite__' ? '常用' : GROUP_LABELS[group]}</div>}
              <div
                data-idx={i}
                className={`slash-item${i === selected ? ' active' : ''}`}
                onMouseEnter={() => setSelected(i)}
                onMouseDown={(e) => { e.preventDefault(); command(item); }}
              >
                <span className="slash-icon">{item.icon}</span>
                <span className="slash-text">
                  <b>{item.title}</b>
                  <small>{item.description}</small>
                </span>
                <button
                  type="button"
                  className={`slash-fav${isFav ? ' is-on' : ''}`}
                  title={isFav ? '取消常用' : '加入常用'}
                  onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); toggleFavorite(id); }}
                >
                  {isFav ? '★' : '☆'}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    );
  }
);

SlashMenu.displayName = 'SlashMenu';
