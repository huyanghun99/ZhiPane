import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check, Plus, Search, Download, Upload, Pencil, Star, Trash2, Settings as SettingsIcon, X
} from 'lucide-react';
import { useToast } from '../../components/Toast';
import { useDialog } from '../../components/Dialog';
import {
  listNav, createGroup, updateGroup, deleteGroup, createLink, updateLink, deleteLink,
  recordOpen, reorderNav, getSearchEngines, setSearchEngine, deleteSearchEngine, exportNav, importNav,
  type NavGroup, type SearchEngine, buildSearchUrl, firstChar
} from './api';

const DEFAULT_ENGINE: SearchEngine = { id: '', workspaceId: '', name: 'Bing', urlTemplate: 'https://cn.bing.com/search?q=%s', isDefault: true };

function faviconUrl(url: string): string {
  try { return `https://icons.duckduckgo.com/ip3/${new URL(url).hostname}.ico`; }
  catch { return ''; }
}

/** Isolated clock — owns its own 1s tick so the whole nav tree doesn't
 *  re-render every second just to refresh the time display. */
function NavClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  const clock = now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const dateStr = now.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  return (
    <header className="nav-header">
      <div className="nav-clock">{clock}</div>
      <div className="nav-date">{dateStr}</div>
    </header>
  );
}

export function NavView({ workspace }: { workspace: { id: string } }) {
  const qc = useQueryClient();
  const toast = useToast();
  const dialog = useDialog();
  const workspaceId = workspace.id;

  const { data, isLoading } = useQuery({
    queryKey: ['nav', workspaceId],
    queryFn: () => listNav()
  });
  const { data: engineData } = useQuery({
    queryKey: ['nav-engine', workspaceId],
    queryFn: () => getSearchEngines()
  });

  const groups: NavGroup[] = useMemo(() => data?.groups ?? [], [data]);
  const engines: SearchEngine[] = useMemo(() => engineData?.engines ?? [DEFAULT_ENGINE], [engineData]);
  const activeEngine = useMemo(() => engines.find((e) => e.isDefault) ?? engines[0] ?? DEFAULT_ENGINE, [engines]);

  const [editMode, setEditMode] = useState(false);
  const [search, setSearch] = useState('');
  const [engineModal, setEngineModal] = useState(false);
  const [engineDraft, setEngineDraft] = useState({ id: '' as string | undefined, name: '', urlTemplate: '' });

  // mutations
  const invalidate = useCallback(() => qc.invalidateQueries({ queryKey: ['nav', workspaceId] }), [qc, workspaceId]);

  const createGroupMut = useMutation({
    mutationFn: (title: string) => createGroup(title, groups.length),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`新增分组失败：${e.message}`)
  });
  const updateGroupMut = useMutation({ mutationFn: ({ id, title }: { id: string; title: string }) => updateGroup(id, { title }), onSuccess: invalidate });
  const deleteGroupMut = useMutation({ mutationFn: (id: string) => deleteGroup(id), onSuccess: invalidate });

  const createLinkMut = useMutation({
    mutationFn: ({ groupId, name, url }: { groupId: string; name: string; url: string }) => {
      const g = groups.find((x) => x.id === groupId);
      return createLink(groupId, { name, url, iconChar: firstChar(name), position: g ? g.links.length : 0 });
    },
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`新增网址失败：${e.message}`)
  });
  const updateLinkMut = useMutation({
    mutationFn: ({ id, ...body }: { id: string; name?: string; url?: string; iconChar?: string | null }) => updateLink(id, body),
    onSuccess: invalidate
  });
  const deleteLinkMut = useMutation({ mutationFn: (id: string) => deleteLink(id), onSuccess: invalidate });
  const reorderMut = useMutation({ mutationFn: reorderNav, onSuccess: invalidate });
  const engineMut = useMutation({
    mutationFn: setSearchEngine,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['nav-engine', workspaceId] }); setEngineModal(false); toast.success('搜索引擎已保存'); }
  });
  const engineDeleteMut = useMutation({
    mutationFn: deleteSearchEngine,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['nav-engine', workspaceId] }); toast.success('搜索引擎已删除'); }
  });

  // Local bookmarks are filtered live; the same input can still launch an
  // external search with a temporary engine prefix (g/b/add engine name).
  const [sortByOpens, setSortByOpens] = useState(false);
  const localHits = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? groups
          .map((g) => ({ ...g, links: g.links.filter((l) =>
            (l.name ?? '').toLowerCase().includes(q) || (l.url ?? '').toLowerCase().includes(q)) }))
          .filter((g) => g.links.length > 0)
      : groups;
    return sortByOpens
      ? filtered.map((g) => ({ ...g, links: [...g.links].sort((a, b) => (b.openCount ?? 0) - (a.openCount ?? 0)) }))
      : filtered;
  }, [groups, search, sortByOpens]);

  const onSearch = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    let q = search.trim();
    if (!q) return;
    const prefix = q.match(/^(\S+)\s+(.+)$/);
    let engine = activeEngine;
    if (prefix) {
      const hit = engines.find((en) => en.name.toLowerCase() === prefix[1].toLowerCase());
      if (hit) { engine = hit; q = prefix[2]; }
    }
    const direct = /^https?:\/\//i.test(q) ? q : /^[\w-]+(\.[\w-]+)+/.test(q) ? `https://${q}` : null;
    if (direct) { window.open(direct, '_blank', 'noopener,noreferrer'); setSearch(''); return; }
    const flat = localHits.flatMap((g) => g.links);
    if (flat.length === 1) { onOpenLink(flat[0].id, flat[0].url); setSearch(''); return; }
    window.open(buildSearchUrl(engine.urlTemplate, q), '_blank', 'noopener,noreferrer');
    setSearch('');
  };

  // open link (record + navigate)
  const onOpenLink = (id: string, url: string) => {
    if (editMode) return;
    recordOpen(id);
    window.open(url, '_blank');
  };

  // ----- modals (add site / add group) -----
  const [siteModal, setSiteModal] = useState<{ groupId: string; linkId: string | null } | null>(null);
  const [siteName, setSiteName] = useState('');
  const [siteUrl, setSiteUrl] = useState('');
  // Open state is separate from the editing id: using `null` for both "closed"
  // and "new group" made openGroupModal(null) a no-op (React bails out on the
  // same value), so the new-group dialog never rendered.
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupName, setGroupName] = useState('');

  const openSiteModal = (groupId: string, linkId: string | null) => {
    const link = linkId ? groups.flatMap((g) => g.links).find((l) => l.id === linkId) : null;
    setSiteName(link?.name ?? '');
    setSiteUrl(link?.url ?? '');
    setSiteModal({ groupId, linkId });
  };
  const saveSite = () => {
    if (!siteModal || !siteName.trim() || !siteUrl.trim()) return;
    let url = siteUrl.trim();
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    if (siteModal.linkId) {
      updateLinkMut.mutate({ id: siteModal.linkId, name: siteName.trim(), url });
    } else {
      createLinkMut.mutate({ groupId: siteModal.groupId, name: siteName.trim(), url });
    }
    setSiteModal(null);
  };
  const openGroupModal = (id: string | null) => {
    setGroupName(id ? (groups.find((g) => g.id === id)?.title ?? '') : '');
    setEditingGroupId(id);
    setGroupModalOpen(true);
  };
  const closeGroupModal = () => { setGroupModalOpen(false); setEditingGroupId(null); };
  const saveGroup = () => {
    if (!groupName.trim()) return;
    if (editingGroupId) updateGroupMut.mutate({ id: editingGroupId, title: groupName.trim() });
    else createGroupMut.mutate(groupName.trim());
    closeGroupModal();
  };

  // ----- drag & drop -----
  const dragRef = useRef<{ type: 'card' | 'group'; groupId?: string; linkId?: string; index?: number } | null>(null);
  const lastDragAt = useRef(0);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);

  const moveCard = (sGroupId: string, sIdx: number, tGroupId: string, tIdx: number) => {
    const sGroup = groups.find((g) => g.id === sGroupId);
    const tGroup = groups.find((g) => g.id === tGroupId);
    if (!sGroup || !tGroup) return;
    const moved = sGroup.links[sIdx];
    const nextGroups = groups.map((g) => ({ ...g, links: [...g.links] }));
    const sg = nextGroups.find((g) => g.id === sGroupId)!;
    const tg = nextGroups.find((g) => g.id === tGroupId)!;
    sg.links.splice(sIdx, 1);
    tg.links.splice(tIdx, 0, moved);
    // optimistic order + persist
    const linkOrders = nextGroups.flatMap((g) =>
      g.links.map((l, i) => ({ id: l.id, groupId: g.id, position: i }))
    );
    const groupOrders = nextGroups.map((g, i) => ({ id: g.id, position: i }));
    qc.setQueryData(['nav', workspaceId], { groups: nextGroups });
    reorderMut.mutate({ groups: groupOrders, links: linkOrders });
  };
  const moveGroup = (sIdx: number, tIdx: number) => {
    if (sIdx === tIdx) return;
    const next = [...groups];
    const [m] = next.splice(sIdx, 1);
    next.splice(tIdx, 0, m);
    qc.setQueryData(['nav', workspaceId], { groups: next });
    reorderMut.mutate({ groups: next.map((g, i) => ({ id: g.id, position: i })) });
  };

  // export / import
  const onExport = async () => {
    try {
      const data = await exportNav();
      const blob = new Blob([JSON.stringify(data.groups, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `zhipane_nav_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
    } catch { toast.error('导出失败'); }
  };
  const fileRef = useRef<HTMLInputElement>(null);
  const onImportFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error('格式错误');
      await importNav(parsed.map((g: { title: string; links?: { name: string; url: string; iconChar?: string }[] }) => ({
        title: g.title, links: (g.links ?? []).map((l) => ({ name: l.name, url: l.url, iconChar: l.iconChar }))
      })));
      invalidate();
      toast.success('导航数据已导入');
    } catch { toast.error('导入失败：文件格式错误'); }
  };

  // Controls now live in NavView's own control bar and call these handlers
  // directly — no shell-level sidebar and no CustomEvent relay.

  return (
    <div className={`nav-view${editMode ? ' edit' : ''}`}>
      <NavClock />

      <div className="nav-searchwrap">
        <Search size={20} className="nav-search-icon" />
        <input
          className="nav-search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={onSearch}
          placeholder={`使用 ${activeEngine.name} 搜索…`}
        />
        <button className={`nav-engine-btn${sortByOpens ? ' is-active' : ''}`} title="按打开次数排序" onClick={() => setSortByOpens((v) => !v)}>
          <Star size={16} />
        </button>
        <button className="nav-engine-btn" title="搜索引擎设置" onClick={() => { setEngineDraft({ id: activeEngine.id || undefined, name: activeEngine.name, urlTemplate: activeEngine.urlTemplate }); setEngineModal(true); }}>
          <SettingsIcon size={16} />
        </button>
      </div>

      {isLoading ? (
        <div className="nav-loading">加载中…</div>
      ) : (
        <div className="nav-container">
          {localHits.length === 0 && (
            <div className="nav-empty">
              <p>{search.trim() ? '没有匹配的书签。' : '还没有导航分组。'}</p>
              <button className="btn-primary" onClick={() => openGroupModal(null)}><Plus size={14} /> 新建分组</button>
            </div>
          )}
          {localHits.map((group, gIndex) => (
            <section
              key={group.id}
              id={`nav-group-${group.id}`}
              className={`nav-group ${dragOverGroup === group.id ? 'drag-over' : ''}`}
              onDragOver={editMode ? (e) => { e.preventDefault(); setDragOverGroup(group.id); } : undefined}
              onDragLeave={editMode ? () => setDragOverGroup(null) : undefined}
              onDrop={editMode ? (e) => {
                e.preventDefault(); setDragOverGroup(null);
                const d = dragRef.current;
                if (d?.type === 'group') moveGroup(d.index!, gIndex);
                else if (d?.type === 'card') moveCard(d.groupId!, d.index!, group.id, group.links.length);
              } : undefined}
            >
              <div
                className="nav-group-head"
                draggable={editMode}
                onDragStart={editMode ? (e) => { lastDragAt.current = Date.now(); dragRef.current = { type: 'group', index: gIndex }; (e.target as HTMLElement).classList.add('dragging'); } : undefined}
                onDragEnd={editMode ? (e) => { (e.target as HTMLElement).classList.remove('dragging'); dragRef.current = null; } : undefined}
              >
                <span className="nav-group-title">{group.title}</span>
                {editMode && (
                  <span className="nav-group-actions">
                    <button className="nav-mini" title="重命名分组" onClick={() => openGroupModal(group.id)}><Pencil size={12} /><span>重命名</span></button>
                    <button className="nav-mini danger" title="删除分组" onClick={() => { dialog.confirm({ title: '删除分组', message: '删除分组及全部链接？', danger: true }).then((ok) => { if (ok) deleteGroupMut.mutate(group.id); }); }}><Trash2 size={12} /><span>删除</span></button>
                  </span>
                )}
              </div>
              <div className="nav-grid">
                {group.links.map((link, lIndex) => (
                  <div
                    key={link.id}
                    className="nav-card"
                    draggable={editMode}
                    onDragStart={editMode ? (e) => { lastDragAt.current = Date.now(); dragRef.current = { type: 'card', groupId: group.id, linkId: link.id, index: lIndex }; (e.target as HTMLElement).classList.add('dragging'); } : undefined}
                    onDragEnd={editMode ? (e) => { (e.target as HTMLElement).classList.remove('dragging'); dragRef.current = null; } : undefined}
                    onDragOver={editMode ? (e) => e.preventDefault() : undefined}
                    onDrop={editMode ? (e) => {
                      e.preventDefault(); e.stopPropagation();
                      const d = dragRef.current;
                      if (d?.type === 'card') moveCard(d.groupId!, d.index!, group.id, lIndex);
                    } : undefined}
                    onClick={() => {
                      // A drag often emits a trailing click; don't open the edit
                      // modal (or the URL) right after reordering a card.
                      if (Date.now() - lastDragAt.current < 250) return;
                      if (editMode) openSiteModal(group.id, link.id);
                      else onOpenLink(link.id, link.url);
                    }}
                  >
                    {editMode && (
                      <button className="nav-card-del" title="删除网址" onClick={(e) => { e.stopPropagation(); dialog.confirm({ title: '删除链接', message: '删除该链接？', danger: true }).then((ok) => { if (ok) deleteLinkMut.mutate(link.id); }); }}><X size={13} /></button>
                    )}
                    <div className="nav-text-icon">
                      <img src={faviconUrl(link.url)} alt="" onError={(e) => e.currentTarget.remove()} />
                      <span>{link.iconChar || firstChar(link.name)}</span>
                    </div>
                    <span>{link.name}</span>
                  </div>
                ))}
                {editMode && (
                  <div className="nav-card nav-add" onClick={() => openSiteModal(group.id, null)}>
                    <Plus size={24} />
                  </div>
                )}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* site modal */}
      {siteModal && (
        <div className="nav-modal-overlay" onClick={() => setSiteModal(null)}>
          <div className="nav-modal" onClick={(e) => e.stopPropagation()}>
            <h3>{siteModal.linkId ? '编辑网站' : '添加网站'}</h3>
            <div className="nav-form-group"><label>名称</label><input value={siteName} onChange={(e) => setSiteName(e.target.value)} placeholder="网站名称" autoFocus /></div>
            <div className="nav-form-group"><label>网址</label><input value={siteUrl} onChange={(e) => setSiteUrl(e.target.value)} placeholder="https://example.com" /></div>
            <div className="nav-modal-btns">
              <button className="nav-btn-cancel" onClick={() => setSiteModal(null)}>取消</button>
              <button className="nav-btn-confirm" onClick={saveSite}>确认</button>
            </div>
          </div>
        </div>
      )}
      {/* group modal */}
      {groupModalOpen && (
        <div className="nav-modal-overlay" onClick={closeGroupModal}>
          <div className="nav-modal" onClick={(e) => e.stopPropagation()}>
            <h3>{editingGroupId ? '重命名分组' : '新建分组'}</h3>
            <div className="nav-form-group"><label>分组名称</label><input value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="分组名称" autoFocus /></div>
            <div className="nav-modal-btns">
              <button className="nav-btn-cancel" onClick={closeGroupModal}>取消</button>
              <button className="nav-btn-confirm" onClick={saveGroup}>确认</button>
            </div>
          </div>
        </div>
      )}
      {/* engine modal */}
      {engineModal && (
        <div className="nav-modal-overlay" onClick={() => setEngineModal(false)}>
          <div className="nav-modal" onClick={(e) => e.stopPropagation()}>
            <h3>搜索引擎设置</h3>
            <div className="nav-form-group"><label>名称</label><input value={engineDraft.name} onChange={(e) => setEngineDraft({ ...engineDraft, name: e.target.value })} placeholder="如 Bing / Google" /></div>
            <div className="nav-form-group"><label>搜索地址（用 %s 代替关键词）</label><input value={engineDraft.urlTemplate} onChange={(e) => setEngineDraft({ ...engineDraft, urlTemplate: e.target.value })} placeholder="https://cn.bing.com/search?q=%s" /></div>
            <div className="nav-engine-list">
              {engines.map((e) => (
                <div key={e.id || e.name} className="nav-engine-row">
                  <span>{e.name}{e.isDefault ? ' · 默认' : ''}</span>
                  <button className="nav-btn-cancel" onClick={() => setEngineDraft({ id: e.id, name: e.name, urlTemplate: e.urlTemplate })}>编辑</button>
                  {!e.isDefault && e.id && (
                    <>
                      <button className="nav-btn-cancel" onClick={() => engineMut.mutate({ id: e.id, name: e.name, urlTemplate: e.urlTemplate, isDefault: true })}>设为默认</button>
                      <button className="nav-btn-cancel" onClick={() => engineDeleteMut.mutate(e.id)}>删除</button>
                    </>
                  )}
                </div>
              ))}
            </div>
            <div className="nav-modal-btns">
              <button className="nav-btn-cancel" onClick={() => setEngineDraft({ id: undefined, name: '', urlTemplate: '' })}>新增</button>
              <button className="nav-btn-cancel" onClick={() => setEngineModal(false)}>取消</button>
              <button className="nav-btn-confirm" onClick={() => engineMut.mutate({ ...engineDraft, isDefault: true })}>保存为默认</button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom dock. Resting state exposes only 编辑 / 导入 / 导出; entering
          edit mode unlocks group + link create / rename / delete inline. */}
      <div className="nav-controlbar">
        {editMode && (
          <>
            <button className="nav-ctrl" onClick={() => openGroupModal(null)}><Plus size={15} /> 分组</button>
            <span className="nav-ctrl-sep" />
          </>
        )}
        <button className="nav-ctrl" onClick={() => fileRef.current?.click()} title="从 JSON 文件导入导航数据"><Upload size={15} /> 导入</button>
        <button className="nav-ctrl" onClick={onExport} title="导出导航数据为 JSON 文件"><Download size={15} /> 导出</button>
        <button className="nav-ctrl primary" onClick={() => setEditMode((v) => !v)}>
          {editMode ? <Check size={15} /> : <Pencil size={15} />} {editMode ? '完成' : '编辑'}
        </button>
        <input ref={fileRef} type="file" accept=".json" style={{ display: 'none' }} onChange={(e) => { if (e.target.files?.[0]) onImportFile(e.target.files[0]); e.target.value = ''; }} />
      </div>
    </div>
  );
}
