import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Brain, CheckSquare, Compass, CornerDownLeft, FileText, Home, LayoutGrid, PenLine, Search, Settings, Archive, Wand2
} from 'lucide-react';
import { pinyin } from 'pinyin-pro';
import { api } from '../api';
import type { MainRoute, TreeNode } from '../types';

function flatten(tree: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (nodes: TreeNode[]) => { for (const n of nodes) { out.push(n); walk(n.children); } };
  walk(tree);
  return out;
}

type ContentHit = { id: string; pageId?: string; title: string; excerpt?: string; snippet?: string };

type Item =
  | { kind: 'page'; id: string; title: string; subtitle?: string }
  | { kind: 'command'; id: string; title: string; icon: React.ReactNode; run: () => void }
  | { kind: 'task'; id: string; title: string; subtitle?: string; run: () => void }
  | { kind: 'link'; id: string; title: string; subtitle?: string; run: () => void }
  | { kind: 'search'; id: string; title: string };

/**
 * Command Palette (Phase 3) — the unified "search or run a command" surface,
 * opened with ⌘/Ctrl+K. Ties notes, organize, search and ask together so they
 * feel like one product rather than separate screens.
 *
 * Phase C2.3 (U9): matching is no longer limited to exact title `includes`.
 * Titles are also indexed by pinyin (full + initials) so e.g. "wd" / "wendang"
 * matches "文档"; and when a workspace is present we also run a workspace-wide
 * keyword content search (`/api/search?mode=keyword`) so users can jump straight
 * to a page from its body text.
 */
export function CommandPalette({
  open, onClose, tree, onSelectPage, onNavigate, onNewNote, onRunSearch, workspaceId, spaceId, onOpenTask, initialQuery = ''
}: {
  open: boolean;
  onClose: () => void;
  tree: TreeNode[];
  onSelectPage: (id: string) => void;
  onNavigate: (r: MainRoute) => void;
  onNewNote: () => void;
  onRunSearch: (q: string) => void;
  workspaceId: string;
  spaceId?: string | null;
  onOpenTask?: (id: string, title?: string) => void;
  /** Pre-fill from another surface (e.g. the nav page's ⌘K button). */
  initialQuery?: string;
}) {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [contentHits, setContentHits] = useState<ContentHit[]>([]);
  const [crossHits, setCrossHits] = useState<Item[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const onNavigateRef = useRef(onNavigate);
  const onOpenTaskRef = useRef(onOpenTask);
  useEffect(() => { onNavigateRef.current = onNavigate; }, [onNavigate]);
  useEffect(() => { onOpenTaskRef.current = onOpenTask; }, [onOpenTask]);

  useEffect(() => {
    if (open) { setQ(initialQuery); setActive(0); setContentHits([]); setCrossHits([]); setTimeout(() => inputRef.current?.focus(), 20); }
  }, [open, initialQuery]);

  const flat = useMemo(() => flatten(tree), [tree]);

  // Phase C2.3 (U9): precompute pinyin (full + initials) for every page title so
  // we can fuzzy-match romanized / initial queries against Chinese titles.
  const pinyinIndex = useMemo(() => {
    const map = new Map<string, { full: string; initials: string }>();
    for (const n of flat) {
      const t = n.title || '';
      if (!t) continue;
      try {
        const arr = pinyin(t, { toneType: 'none', type: 'array' }) as string[];
        map.set(n.id, { full: arr.join(''), initials: arr.map((s) => s[0] ?? '').join('') });
      } catch {
        /* ignore — fall back to plain title match */
      }
    }
    return map;
  }, [flat]);

  // Phase C2.3 (U9): workspace-wide keyword content search, debounced + aborted
  // on each keystroke so only the latest query resolves.
  useEffect(() => {
    const query = q.trim();
    if (!query || !workspaceId) { setContentHits([]); return; }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      api<{ results: ContentHit[] }>('/api/search', {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          ...(spaceId ? { spaceId } : {}),
          query,
          limit: 6,
          mode: 'keyword'
        }),
        signal: ctrl.signal
      })
        .then((res) => { if (!ctrl.signal.aborted) setContentHits(res.results ?? []); })
        .catch((e: Error) => { if (e.name !== 'AbortError') setContentHits([]); });
    }, 300);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [q, workspaceId, spaceId]);

  // Tasks and bookmarks are workspace-scoped; fetch them on demand so ⌘K is
  // a real global entry point even while the user is in another module. Debounce
  // like /api/search so typing five characters issues one request, not five.
  useEffect(() => {
    const query = q.trim().toLowerCase();
    if (!query || !workspaceId) { setCrossHits([]); return; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      void Promise.all([
        api<{ tasks: { id: string; title: string; status: string }[] }>(`/api/tasks?workspaceId=${workspaceId}`, { signal: ctrl.signal }),
        api<{ groups: { links: { id: string; name: string; url: string }[] }[] }>(`/api/nav?workspaceId=${workspaceId}`, { signal: ctrl.signal })
      ]).then(([taskData, navData]) => {
        if (ctrl.signal.aborted) return;
        const tasks: Item[] = (taskData.tasks ?? [])
          .filter((t) => (t.title ?? '').toLowerCase().includes(query))
          .slice(0, 5)
          .map((t) => ({
            kind: 'task', id: t.id, title: t.title, subtitle: '任务',
            run: () => { if (onOpenTaskRef.current) onOpenTaskRef.current(t.id, t.title); else onNavigateRef.current('tasks'); }
          }));
        const links: Item[] = (navData.groups ?? [])
          .flatMap((g) => g.links ?? [])
          .filter((l) => (l.name ?? '').toLowerCase().includes(query) || (l.url ?? '').toLowerCase().includes(query))
          .slice(0, 5)
          .map((l) => ({
            kind: 'link', id: l.id, title: l.name, subtitle: l.url,
            run: () => { window.open(l.url, '_blank', 'noopener,noreferrer'); }
          }));
        setCrossHits([...tasks, ...links]);
      }).catch(() => { if (!ctrl.signal.aborted) setCrossHits([]); });
    }, 300);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [q, workspaceId]);

  const commands = useMemo<Item[]>(() => [
    { kind: 'command', id: 'new', title: '新建笔记', icon: <PenLine size={15} />, run: onNewNote },
    { kind: 'command', id: 'home', title: '前往首页', icon: <Home size={15} />, run: () => onNavigate('home') },
    { kind: 'command', id: 'organize', title: '前往智能整理', icon: <Wand2 size={15} />, run: () => onNavigate('organize') },
    { kind: 'command', id: 'ask', title: '前往知识问答', icon: <Brain size={15} />, run: () => onNavigate('ask') },
    { kind: 'command', id: 'map', title: '前往关系图', icon: <LayoutGrid size={15} />, run: () => onNavigate('map') },
    { kind: 'command', id: 'tasks', title: '打开任务管理', icon: <CheckSquare size={15} />, run: () => onNavigate('tasks') },
    { kind: 'command', id: 'nav', title: '打开常用导航', icon: <Compass size={15} />, run: () => onNavigate('nav') },
    { kind: 'command', id: 'archive', title: '打开归档中心', icon: <Archive size={15} />, run: () => onNavigate('archive') },
    { kind: 'command', id: 'settings', title: '打开设置', icon: <Settings size={15} />, run: () => onNavigate('settings') }
  ], [onNavigate, onNewNote]);

  const sections = useMemo<{ label?: string; items: Item[] }[]>(() => {
    const query = q.trim().toLowerCase();
    if (!query) return [{ items: commands }];

    // Merge title + content matches by pageId: one page, one result, with the
    // body snippet shown under its title.
    type PageItem = Extract<Item, { kind: 'page' }>;
    const pageMap = new Map<string, PageItem>();
    const addPage = (item: PageItem) => {
      const existing = pageMap.get(item.id);
      if (!existing) { pageMap.set(item.id, item); return; }
      if (!existing.subtitle && item.subtitle) pageMap.set(item.id, { ...existing, subtitle: item.subtitle });
    };
    flat
      .filter((n) => {
        const title = (n.title || '').toLowerCase();
        if (title.includes(query)) return true;
        const py = pinyinIndex.get(n.id);
        return !!py && (py.full.includes(query) || py.initials.includes(query));
      })
      .slice(0, 8)
      .forEach((n) => addPage({ kind: 'page', id: n.id, title: n.title || '未命名笔记' }));
    contentHits.forEach((h) => addPage({
      kind: 'page',
      id: h.pageId ?? h.id,
      title: h.title || '未命名笔记',
      subtitle: (h.excerpt || h.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 90)
    }));

    const pageItems: Item[] = [...pageMap.values()].slice(0, 12);
    const cmdHits = commands.filter((c) => c.title.toLowerCase().includes(query));

    const out: { label?: string; items: Item[] }[] = [];
    if (pageItems.length) out.push({ label: '页面', items: pageItems });
    if (crossHits.length) out.push({ label: '任务与书签', items: crossHits });
    if (cmdHits.length) out.push({ label: '命令', items: cmdHits });
    out.push({ items: [{ kind: 'search', id: 'search', title: `在全部笔记中搜索「${q.trim()}」` }] });
    return out;
  }, [q, flat, pinyinIndex, contentHits, crossHits, commands]);

  const flatItems = useMemo(() => sections.flatMap((s) => s.items), [sections]);

  useEffect(() => { setActive(0); }, [q]);

  if (!open) return null;

  const choose = (item: Item) => {
    if (item.kind === 'page') onSelectPage(item.id);
    else if (item.kind === 'command' || item.kind === 'task' || item.kind === 'link') item.run();
    else onRunSearch(q.trim());
    onClose();
  };

  return (
    <div className="cmdk-backdrop" onClick={onClose}>
      <div className="cmdk" onClick={(e) => e.stopPropagation()}>
        <div className="cmdk-input">
          <Search size={17} />
          <input
            ref={inputRef}
            value={q}
            placeholder="搜索笔记（支持拼音/内容），或输入命令…"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              // Leave candidate selection to the IME while composing Chinese.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, flatItems.length - 1)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
              else if (e.key === 'Enter') { e.preventDefault(); if (flatItems[active]) choose(flatItems[active]); }
              else if (e.key === 'Escape') onClose();
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="cmdk-list">
          {flatItems.length === 0 && <div className="cmdk-empty">没有匹配项</div>}
          {sections.map((sec, si) => (
            <div key={si} className="cmdk-section">
              {sec.label && <div className="cmdk-section-label">{sec.label}</div>}
              {sec.items.map((item) => {
                const i = flatItems.indexOf(item);
                return (
                  <button
                    key={`${item.kind}-${item.id}`}
                    className={`cmdk-item${i === active ? ' active' : ''}`}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => choose(item)}
                  >
                    <span className="cmdk-item-icon">
                      {item.kind === 'page' ? <FileText size={15} />
                        : item.kind === 'task' ? <CheckSquare size={15} />
                        : item.kind === 'link' ? <Compass size={15} />
                        : item.kind === 'search' ? <Search size={15} />
                        : (item as { icon: React.ReactNode }).icon}
                    </span>
                    <span className="cmdk-item-body">
                      <span className="cmdk-item-title">{item.title}</span>
                      {item.kind === 'page' && item.subtitle && (
                        <span className="cmdk-item-sub">{item.subtitle}</span>
                      )}
                    </span>
                    {i === active && <CornerDownLeft size={13} className="cmdk-enter" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
