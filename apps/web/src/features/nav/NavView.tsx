import { useCallback, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DndContext, DragOverlay, KeyboardSensor, MeasuringStrategy, PointerSensor,
  closestCenter, useSensor, useSensors,
  type DragEndEvent, type DragOverEvent, type DragStartEvent
} from '@dnd-kit/core';
import {
  SortableContext, rectSortingStrategy, sortableKeyboardCoordinates,
  useSortable, verticalListSortingStrategy
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Download, GripVertical, MoreHorizontal, Pencil, Plus, Search,
  Settings as SettingsIcon, Star, Trash2, Upload
} from 'lucide-react';
import { navHttpUrl, navImportSchema } from '@zhipane/shared';
import { useToast } from '../../components/Toast';
import { useDialog } from '../../components/Dialog';
import {
  listNav, createGroup, updateGroup, deleteGroup, createLink, updateLink, deleteLink,
  recordOpen, reorderNav, getSearchEngines, setSearchEngine, deleteSearchEngine, exportNav, importNav,
  type NavGroup, type NavLink, type SearchEngine, buildSearchUrl, firstChar
} from './api';

const DEFAULT_ENGINE: SearchEngine = { id: '', workspaceId: '', name: 'Bing', urlTemplate: 'https://cn.bing.com/search?q=%s', isDefault: true };

function SortableGroup({ group, highlighted, children, onRename, onDelete }: {
  group: NavGroup;
  highlighted: boolean;
  children: React.ReactNode;
  onRename: () => void;
  onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: `group:${group.id}` });
  return (
    <section
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`nav-group${highlighted ? ' drag-over' : ''}${isDragging ? ' dragging' : ''}`}
    >
      <div className="nav-group-head">
        <button className="nav-grip" title="拖动分组排序" aria-label="拖动分组排序" {...attributes} {...listeners}>
          <GripVertical size={13} />
        </button>
        <span className="nav-group-title">{group.title}</span>
        <span className="nav-group-actions">
          <button className="nav-icon-btn" title="重命名分组" aria-label="重命名分组" onClick={onRename}><Pencil size={13} /></button>
          <button className="nav-icon-btn danger" title="删除分组" aria-label="删除分组" onClick={onDelete}><Trash2 size={13} /></button>
        </span>
      </div>
      {children}
    </section>
  );
}

function SortableLink({ link, onOpen, onEdit, onDelete }: {
  link: NavLink;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: `link:${link.id}`,
    data: { groupId: link.groupId }
  });
  const activate = () => { if (!menuOpen) onOpen(); };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); }
    if (e.key === 'Escape') setMenuOpen(false);
  };
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`nav-card${isDragging ? ' dragging' : ''}`}
      role="link" tabIndex={0} aria-label={link.name}
      onClick={activate}
      onKeyDown={onKeyDown}
    >
      <button
        className="nav-card-grip" title="拖动排序" aria-label="拖动排序"
        {...attributes} {...listeners} onClick={(e) => e.stopPropagation()}
      >
        <GripVertical size={13} />
      </button>
      <button
        className="nav-card-menu-btn" title="更多操作" aria-label="更多操作"
        onClick={(e) => { e.stopPropagation(); setMenuOpen((v) => !v); }}
      >
        <MoreHorizontal size={15} />
      </button>
      {menuOpen && (
        <div className="nav-card-menu" onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { setMenuOpen(false); onEdit(); }}><Pencil size={13} /> 编辑</button>
          <button className="danger" onClick={() => { setMenuOpen(false); onDelete(); }}><Trash2 size={13} /> 删除</button>
        </div>
      )}
      <div className="nav-text-icon">{link.iconChar || firstChar(link.name)}</div>
      <span className="nav-card-name">{link.name}</span>
    </div>
  );
}

export function NavView({ workspace }: { workspace: { id: string } }) {
  const qc = useQueryClient();
  const toast = useToast();
  const dialog = useDialog();
  const workspaceId = workspace.id;

  const { data, isLoading } = useQuery({ queryKey: ['nav', workspaceId], queryFn: () => listNav(workspaceId) });
  const { data: engineData } = useQuery({ queryKey: ['nav-engine', workspaceId], queryFn: () => getSearchEngines(workspaceId) });

  const groups: NavGroup[] = useMemo(() => data?.groups ?? [], [data]);
  const allLinks = useMemo(() => groups.flatMap((g) => g.links), [groups]);
  const engines: SearchEngine[] = useMemo(() => engineData?.engines ?? [DEFAULT_ENGINE], [engineData]);
  const activeEngine = useMemo(() => engines.find((e) => e.isDefault) ?? engines[0] ?? DEFAULT_ENGINE, [engines]);

  const [search, setSearch] = useState('');
  const [engineModal, setEngineModal] = useState(false);
  const [engineDraft, setEngineDraft] = useState({ id: '' as string | undefined, name: '', urlTemplate: '' });
  const [sortByOpens, setSortByOpens] = useState(false);
  type SearchCandidate = { key: string; label: string; run: () => void };
  const [searchCandidates, setSearchCandidates] = useState<SearchCandidate[]>([]);
  const [candidateIndex, setCandidateIndex] = useState(0);

  const invalidate = useCallback(() => qc.invalidateQueries({ queryKey: ['nav', workspaceId] }), [qc, workspaceId]);
  type ReorderPayload = Parameters<typeof reorderNav>[1];
  type ReorderMutation = { payload: ReorderPayload; snapshot: unknown };

  const createGroupMut = useMutation({
    mutationFn: (title: string) => createGroup(workspaceId, title, groups.length),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`新增分组失败：${e.message}`)
  });
  const updateGroupMut = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => updateGroup(workspaceId, id, { title }),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`重命名分组失败：${e.message}`)
  });
  const deleteGroupMut = useMutation({
    mutationFn: (id: string) => deleteGroup(workspaceId, id),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`删除分组失败：${e.message}`)
  });

  const createLinkMut = useMutation({
    mutationFn: ({ groupId, name, url }: { groupId: string; name: string; url: string }) => {
      const g = groups.find((x) => x.id === groupId);
      return createLink(workspaceId, groupId, { name, url, iconChar: firstChar(name), position: g ? g.links.length : 0 });
    },
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`新增网址失败：${e.message}`)
  });
  const updateLinkMut = useMutation({
    mutationFn: ({ id, ...body }: { id: string; name?: string; url?: string; iconChar?: string | null }) => updateLink(workspaceId, id, body),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`保存网址失败：${e.message}`)
  });
  const deleteLinkMut = useMutation({
    mutationFn: (id: string) => deleteLink(workspaceId, id),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`删除网址失败：${e.message}`)
  });
  const reorderMut = useMutation({
    mutationFn: ({ payload }: ReorderMutation) => reorderNav(workspaceId, payload),
    onSuccess: invalidate,
    onError: (e: Error, vars) => {
      qc.setQueryData(['nav', workspaceId], vars.snapshot);
      toast.error(`排序保存失败：${e.message}`);
    }
  });
  const engineMut = useMutation({
    mutationFn: (body: Parameters<typeof setSearchEngine>[1]) => setSearchEngine(workspaceId, body),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['nav-engine', workspaceId] }); setEngineModal(false); toast.success('搜索引擎已保存'); },
    onError: (e: Error) => toast.error(`搜索引擎保存失败：${e.message}`)
  });
  const engineDeleteMut = useMutation({
    mutationFn: (id: string) => deleteSearchEngine(workspaceId, id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['nav-engine', workspaceId] }); toast.success('搜索引擎已删除'); },
    onError: (e: Error) => toast.error(`搜索引擎删除失败：${e.message}`)
  });

  // Local bookmark filtering; Enter still launches an external web search with
  // a temporary engine prefix (g / b / engine name).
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

  const buildSearchCandidates = (): SearchCandidate[] => {
    let q = search.trim();
    if (!q) return [];
    let engine = activeEngine;
    const prefix = q.match(/^(\S+)\s+(.+)$/);
    if (prefix) {
      const hit = engines.find((en) => en.name.toLowerCase() === prefix[1].toLowerCase());
      if (hit) { engine = hit; q = prefix[2]; }
    }
    const list: SearchCandidate[] = [];
    const direct = /^https?:\/\//i.test(q) ? q : /^[\w-]+(\.[\w-]+)+/.test(q) ? `https://${q}` : null;
    if (direct) {
      list.push({ key: 'direct', label: `打开网址 ${q}`, run: () => window.open(direct, '_blank', 'noopener,noreferrer') });
    }
    localHits.flatMap((g) => g.links).slice(0, 5).forEach((link) => {
      list.push({
        key: `link:${link.id}`,
        label: `打开书签「${link.name}」`,
        run: () => onOpenLink(link.id, link.url)
      });
    });
    list.push({
      key: 'web',
      label: `用 ${engine.name} 搜索「${q}」`,
      run: () => window.open(buildSearchUrl(engine.urlTemplate, q), '_blank', 'noopener,noreferrer')
    });
    return list;
  };

  const runCandidate = (candidate: SearchCandidate) => {
    candidate.run();
    setSearchCandidates([]);
    setCandidateIndex(0);
    setSearch('');
  };

  const onSearch = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (searchCandidates.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setCandidateIndex((i) => (i + 1) % searchCandidates.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setCandidateIndex((i) => (i - 1 + searchCandidates.length) % searchCandidates.length); return; }
      if (e.key === 'Escape') { e.preventDefault(); setSearchCandidates([]); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        runCandidate(searchCandidates[candidateIndex] ?? searchCandidates[0]);
        return;
      }
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const list = buildSearchCandidates();
      if (list.length) { setSearchCandidates(list); setCandidateIndex(0); }
    }
  };

  const onOpenLink = (id: string, url: string) => {
    void recordOpen(workspaceId, id);
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  // ----- modals (add site / add group) -----
  const [siteModal, setSiteModal] = useState<{ groupId: string; linkId: string | null } | null>(null);
  const [siteName, setSiteName] = useState('');
  const [siteUrl, setSiteUrl] = useState('');
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupName, setGroupName] = useState('');

  const openSiteModal = (groupId: string, linkId: string | null) => {
    const link = linkId ? allLinks.find((l) => l.id === linkId) : null;
    setSiteName(link?.name ?? '');
    setSiteUrl(link?.url ?? '');
    setSiteModal({ groupId, linkId });
  };
  const saveSite = () => {
    if (!siteModal || !siteName.trim() || !siteUrl.trim()) return;
    let url = siteUrl.trim();
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    if (!navHttpUrl.safeParse(url).success) {
      toast.error('请输入合法的 http(s) 网址');
      return;
    }
    const onSuccess = () => setSiteModal(null);
    if (siteModal.linkId) updateLinkMut.mutate({ id: siteModal.linkId, name: siteName.trim(), url }, { onSuccess });
    else createLinkMut.mutate({ groupId: siteModal.groupId, name: siteName.trim(), url }, { onSuccess });
  };
  const openGroupModal = (id: string | null) => {
    setGroupName(id ? (groups.find((g) => g.id === id)?.title ?? '') : '');
    setEditingGroupId(id);
    setGroupModalOpen(true);
  };
  const closeGroupModal = () => { setGroupModalOpen(false); setEditingGroupId(null); };
  const saveGroup = () => {
    if (!groupName.trim()) return;
    const onSuccess = () => closeGroupModal();
    if (editingGroupId) updateGroupMut.mutate({ id: editingGroupId, title: groupName.trim() }, { onSuccess });
    else createGroupMut.mutate(groupName.trim(), { onSuccess });
  };

  // ----- dnd-kit sorting (cards + groups, including cross-group moves) -----
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);
  const [activeDrag, setActiveDrag] = useState<{ type: 'link' | 'group'; id: string } | null>(null);

  const moveCard = (sGroupId: string, sIdx: number, tGroupId: string, tIdx: number) => {
    const sGroup = groups.find((g) => g.id === sGroupId);
    const tGroup = groups.find((g) => g.id === tGroupId);
    if (!sGroup || !tGroup) return;
    const moved = sGroup.links[sIdx];
    if (!moved) return;
    const prev = qc.getQueryData(['nav', workspaceId]);
    const nextGroups = groups.map((g) => ({ ...g, links: [...g.links] }));
    const sg = nextGroups.find((g) => g.id === sGroupId)!;
    const tg = nextGroups.find((g) => g.id === tGroupId)!;
    sg.links.splice(sIdx, 1);
    // Removing from the same group shifts every later index left by one.
    const insertAt = sGroupId === tGroupId && tIdx > sIdx ? tIdx - 1 : tIdx;
    tg.links.splice(insertAt, 0, { ...moved, groupId: tGroupId });
    const linkOrders = nextGroups.flatMap((g) => g.links.map((l, i) => ({ id: l.id, groupId: g.id, position: i })));
    qc.setQueryData(['nav', workspaceId], { groups: nextGroups });
    reorderMut.mutate({
      snapshot: prev,
      payload: {
        groups: nextGroups.map((g, i) => ({ id: g.id, position: i })),
        links: linkOrders
      }
    });
  };
  const moveGroup = (sIdx: number, tIdx: number) => {
    if (sIdx === tIdx) return;
    const prev = qc.getQueryData(['nav', workspaceId]);
    const next = [...groups];
    const [m] = next.splice(sIdx, 1);
    next.splice(tIdx, 0, m);
    qc.setQueryData(['nav', workspaceId], { groups: next });
    reorderMut.mutate({
      snapshot: prev,
      payload: { groups: next.map((g, i) => ({ id: g.id, position: i })) }
    });
  };

  const groupIdFromOver = (overId: string): string => {
    if (overId.startsWith('group:')) return overId.slice(6);
    if (overId.startsWith('link:')) {
      const linkId = overId.slice(5);
      return groups.find((g) => g.links.some((l) => l.id === linkId))?.id ?? '';
    }
    return '';
  };

  const onDragStart = (e: DragStartEvent) => {
    const id = String(e.active.id);
    setActiveDrag({ type: id.startsWith('group:') ? 'group' : 'link', id: id.replace(/^(group|link):/, '') });
  };
  const onDragOver = (e: DragOverEvent) => {
    setDragOverGroup(e.over ? groupIdFromOver(String(e.over.id)) || null : null);
  };
  const onDragEnd = (e: DragEndEvent) => {
    setDragOverGroup(null);
    setActiveDrag(null);
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const aId = String(active.id);
    const oId = String(over.id);
    if (aId.startsWith('group:')) {
      if (!oId.startsWith('group:')) return;
      moveGroup(
        groups.findIndex((g) => g.id === aId.slice(6)),
        groups.findIndex((g) => g.id === oId.slice(6))
      );
      return;
    }
    if (aId.startsWith('link:')) {
      const linkId = aId.slice(5);
      const src = groups.find((g) => g.links.some((l) => l.id === linkId));
      if (!src) return;
      const sIdx = src.links.findIndex((l) => l.id === linkId);
      let tGroupId = src.id;
      let tIdx = 0;
      if (oId.startsWith('link:')) {
        const targetLinkId = oId.slice(5);
        const tg = groups.find((g) => g.links.some((l) => l.id === targetLinkId));
        if (tg) { tGroupId = tg.id; tIdx = tg.links.findIndex((l) => l.id === targetLinkId); }
      } else if (oId.startsWith('group:')) {
        tGroupId = oId.slice(6);
        tIdx = groups.find((g) => g.id === tGroupId)?.links.length ?? 0;
      }
      moveCard(src.id, sIdx, tGroupId, tIdx);
    }
  };

  // export / import
  const onExport = async () => {
    try {
      const data = await exportNav(workspaceId);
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
      const raw = JSON.parse(text);
      // The exported shape is a bare groups array; wrap it for the shared
      // contract so client and server validate exactly the same fields.
      const parsed = navImportSchema.parse(Array.isArray(raw) ? { groups: raw } : raw);
      await importNav(workspaceId, parsed.groups.map((g) => ({
        title: g.title,
        links: g.links.map((l) => ({ name: l.name, url: l.url, iconChar: l.iconChar?.trim() || null }))
      })));
      invalidate();
      toast.success('导航数据已导入');
    } catch { toast.error('导入失败：文件格式错误或包含非法 URL'); }
  };

  const confirmDeleteGroup = (g: NavGroup) => {
    void dialog.confirm({ title: '删除分组', message: `删除「${g.title}」及全部链接？`, danger: true })
      .then((ok) => { if (ok) deleteGroupMut.mutate(g.id); });
  };
  const confirmDeleteLink = (l: NavLink) => {
    void dialog.confirm({ title: '删除链接', message: `删除「${l.name}」？`, danger: true })
      .then((ok) => { if (ok) deleteLinkMut.mutate(l.id); });
  };

  return (
    <div className="nav-view">
      <div className="nav-searchwrap">
        <Search size={18} className="nav-search-icon" />
        <input
          className="nav-search"
          value={search}
          onChange={(e) => { setSearch(e.target.value); setSearchCandidates([]); setCandidateIndex(0); }}
          onKeyDown={onSearch}
          placeholder={`过滤书签，回车选择打开书签或搜索网页…`}
        />
        <button
          className={`nav-engine-btn${sortByOpens ? ' is-active' : ''}`}
          title="按打开次数排序"
          aria-label="按打开次数排序"
          aria-pressed={sortByOpens}
          onClick={() => setSortByOpens((v) => !v)}
        >
          <Star size={15} />
        </button>
        <button className="nav-engine-btn" title="搜索引擎设置" aria-label="搜索引擎设置" onClick={() => { setEngineDraft({ id: activeEngine.id || undefined, name: activeEngine.name, urlTemplate: activeEngine.urlTemplate }); setEngineModal(true); }}>
          <SettingsIcon size={15} />
        </button>
        {searchCandidates.length > 0 && (
          <div className="nav-search-results" role="listbox" aria-label="搜索结果">
            {searchCandidates.map((candidate, i) => (
              <button
                key={candidate.key}
                role="option"
                aria-selected={i === candidateIndex}
                className={i === candidateIndex ? 'active' : ''}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setCandidateIndex(i)}
                onClick={() => runCandidate(candidate)}
              >
                {candidate.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {isLoading ? (
        <div className="nav-loading">加载中…</div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
          onDragStart={onDragStart}
          onDragOver={onDragOver}
          onDragEnd={onDragEnd}
          onDragCancel={() => { setActiveDrag(null); setDragOverGroup(null); }}
        >
          <SortableContext items={localHits.map((g) => `group:${g.id}`)} strategy={verticalListSortingStrategy}>
          <div className="nav-container">
            {localHits.length === 0 && (
              <div className="nav-empty">
                <p>{search.trim() ? '没有匹配的书签。' : '还没有导航分组。'}</p>
                <button className="primary sm" onClick={() => openGroupModal(null)}><Plus size={14} /> 新建分组</button>
              </div>
            )}
            {localHits.map((group) => (
              <SortableContext key={group.id} items={group.links.map((l) => `link:${l.id}`)} strategy={rectSortingStrategy}>
                <SortableGroup
                  group={group}
                  highlighted={dragOverGroup === group.id}
                  onRename={() => openGroupModal(group.id)}
                  onDelete={() => confirmDeleteGroup(group)}
                >
                  <div className="nav-grid">
                    {group.links.map((link) => (
                      <SortableLink
                        key={link.id}
                        link={link}
                        onOpen={() => onOpenLink(link.id, link.url)}
                        onEdit={() => openSiteModal(group.id, link.id)}
                        onDelete={() => confirmDeleteLink(link)}
                      />
                    ))}
                    <button className="nav-card nav-add" title="添加网址" aria-label="添加网址" onClick={() => openSiteModal(group.id, null)}>
                      <div className="nav-text-icon"><Plus size={22} /></div>
                    </button>
                  </div>
                </SortableGroup>
              </SortableContext>
            ))}
          </div>
          </SortableContext>

          <DragOverlay dropAnimation={{ duration: 180, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }}>
            {activeDrag?.type === 'link' ? (() => {
              const l = allLinks.find((x) => x.id === activeDrag.id);
              return l ? (
                <div className="nav-card nav-card-overlay">
                  <div className="nav-text-icon">{l.iconChar || firstChar(l.name)}</div>
                  <span className="nav-card-name">{l.name}</span>
                </div>
              ) : null;
            })() : activeDrag?.type === 'group' ? (
              <div className="nav-group-overlay">{groups.find((g) => g.id === activeDrag.id)?.title}</div>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}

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

      {/* Direct manipulation: no mode switch. Cards expose their handle and
          menu on hover / focus-within. */}
      <div className="nav-controlbar">
        <button className="nav-ctrl" onClick={() => openGroupModal(null)}><Plus size={15} /> 新建分组</button>
        <span className="nav-ctrl-sep" />
        <button className="nav-ctrl" onClick={() => fileRef.current?.click()} title="从 JSON 文件导入导航数据"><Upload size={15} /> 导入</button>
        <button className="nav-ctrl" onClick={onExport} title="导出导航数据为 JSON 文件"><Download size={15} /> 导出</button>
        <input ref={fileRef} type="file" accept=".json" style={{ display: 'none' }} onChange={(e) => { if (e.target.files?.[0]) void onImportFile(e.target.files[0]); e.target.value = ''; }} />
      </div>
    </div>
  );
}
