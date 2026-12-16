import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Archive, ChevronRight, Download, History, Maximize2, MoreHorizontal, PanelRight, Plus, Printer, Settings2, Share2, Star, Trash2, Upload
} from 'lucide-react';
import { LLM_STATUS_LABEL, useEditorStatus } from './editorStatus';
import { SaveIndicator } from './SaveIndicator';
import { urls } from '../../nav';
import type { MainRoute, Space, TreeNode } from '../../types';

const ROUTE_LABEL: Record<MainRoute, string> = {
  home: '首页', page: '', organize: '智能整理', search: '搜索', ask: '知识问答',
  map: '关系图', archive: '归档中心', settings: '设置', tasks: '任务管理', nav: '常用导航'
};

// Phase C2.2 (U8): ancestor chain from the in-memory tree (the REST API only
// returns a single parentPageId). Reused here after moving crumbs out of TopBar.
function buildCrumbChain(tree: TreeNode[] | undefined, pageId: string | null): TreeNode[] {
  if (!tree || !pageId) return [];
  const byId = new Map<string, TreeNode>();
  const walk = (nodes: TreeNode[]) => { for (const n of nodes) { byId.set(n.id, n); walk(n.children); } };
  walk(tree);
  const chain: TreeNode[] = [];
  const seen = new Set<string>();
  let cur = byId.get(pageId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentPageId ? byId.get(cur.parentPageId) : undefined;
  }
  return chain;
}

/** All nodes under the same parent as `id` (including `id` itself). */
function siblingsOf(tree: TreeNode[] | undefined, id: string): TreeNode[] {
  const byId = new Map<string, TreeNode>();
  const walk = (nodes: TreeNode[]) => { for (const n of nodes) { byId.set(n.id, n); walk(n.children); } };
  walk(tree ?? []);
  const parentId = byId.get(id)?.parentPageId ?? null;
  const out: TreeNode[] = [];
  const collect = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if ((n.parentPageId ?? null) === parentId) out.push(n);
      collect(n.children);
    }
  };
  collect(tree ?? []);
  return out;
}

/** Root-level pages — used while on the space home, where there is no crumb
 *  chain to derive siblings from. */
function topLevelOf(tree: TreeNode[] | undefined): TreeNode[] {
  return (tree ?? []).filter((n) => !n.parentPageId);
}

/** Direct children of a page (the next level down). */
function childrenOf(tree: TreeNode[] | undefined, id: string): TreeNode[] {
  const walk = (nodes: TreeNode[]): TreeNode | undefined => {
    for (const n of nodes) { if (n.id === id) return n; const hit = walk(n.children); if (hit) return hit; }
    return undefined;
  };
  return walk(tree ?? [])?.children ?? [];
}

/**
 * Always-mounted second row for the knowledge-base module. Keeping it out of
 * the header means the row never appears/disappears as pages change — the
 * "unstable buttons" the user reported. Left = breadcrumbs, right = the two
 * everyday actions (favourite / share) plus a "more" menu for everything else.
 */
export function KbToolbar({ space, spaces, route, pageId, pageTitle, tree, onSwitchSpace, onCreateSpace, onCreateNote, onOpenKbSettings, fullWidth, onToggleFullWidth, showRightPanel, rightOpen, onToggleRight, rightToggleRef }: {
  space: Space | null;
  spaces: Space[];
  route: MainRoute;
  pageId: string | null;
  pageTitle?: string | null;
  tree?: TreeNode[];
  onSwitchSpace?: (spId: string) => void;
  onCreateSpace?: () => void;
  onCreateNote?: (parentPageId?: string | null) => void;
  onOpenKbSettings?: () => void;
  fullWidth: boolean;
  onToggleFullWidth: () => void;
  showRightPanel?: boolean;
  rightOpen?: boolean;
  onToggleRight?: () => void;
  rightToggleRef?: RefObject<HTMLButtonElement | null>;
}) {
  const navigate = useNavigate();
  const { status } = useEditorStatus();
  const [openCrumb, setOpenCrumb] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  // .crumbs scrolls horizontally, so an absolutely positioned popover would be
  // clipped. Position the popover against the viewport instead.
  const [popPos, setPopPos] = useState({ top: 0, left: 0 });
  const placePop = (e: ReactMouseEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setPopPos({ top: rect.bottom + 4, left: Math.min(rect.left, window.innerWidth - 196) });
  };
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openCrumb && !moreOpen) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest('.crumb-host')) setOpenCrumb(null);
      if (moreRef.current && !moreRef.current.contains(t)) setMoreOpen(false);
    };
    window.addEventListener('mousedown', onClick);
    return () => window.removeEventListener('mousedown', onClick);
  }, [openCrumb, moreOpen]);

  const crumbTail = route === 'page' ? (pageTitle || status.pageTitle || '未命名笔记') : ROUTE_LABEL[route];
  const crumbChain = useMemo(
    () => (route === 'page' && pageId ? buildCrumbChain(tree, pageId) : []),
    [route, pageId, tree]
  );

  // Windows-Explorer style: text navigates, the chevron opens the level to its
  // RIGHT. The trailing chevron opens the current page's children.
  type Peer = { id: string; label: string; onSelect: () => void };
  type Crumb = {
    key: string;
    label: string;
    onNavigate: () => void;
    peers: Peer[];
    peerTitle: string;
    activePeerId?: string;
    extra?: ReactNode;
    current?: boolean;
    canNewNote?: boolean;
    newNoteParentId?: string | null;
  };
  const renderCrumb = (crumb: Crumb) => {
    const isOpen = openCrumb === crumb.key;
    return (
      <span key={crumb.key} className={`crumb-host${isOpen ? ' open' : ''}`}>
        <button
          className={crumb.current ? 'crumb-current' : 'crumb-link'}
          title={crumb.current ? crumb.label : `打开 ${crumb.label}`}
          onClick={crumb.onNavigate}
        >{crumb.label}</button>
        <button
          className={`crumb-arrow${isOpen ? ' open' : ''}`}
          title="展开下一级 / 同级"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => { placePop(e); setOpenCrumb(isOpen ? null : crumb.key); }}
        ><ChevronRight size={12} /></button>
        {isOpen && (
          <div className="crumb-pop" style={popPos}>
            <div className="crumb-pop-head">{crumb.peerTitle}</div>
            {crumb.peers.length ? crumb.peers.map((peer) => (
              <button
                key={peer.id}
                className={`crumb-pop-item${peer.id === crumb.activePeerId ? ' active' : ''}`}
                onClick={() => { setOpenCrumb(null); peer.onSelect(); }}
              >{peer.label}</button>
            )) : <div className="crumb-pop-empty">暂无可切换项</div>}
            {crumb.extra && <><div className="crumb-pop-sep" />{crumb.extra}</>}
            {onCreateNote && (crumb.canNewNote || crumb.extra) && (
              <>
                <div className="crumb-pop-sep" />
                <button className="crumb-pop-item" onClick={() => { setOpenCrumb(null); onCreateNote(crumb.newNoteParentId); }}>
                  <Plus size={13} /> 新建笔记
                </button>
              </>
            )}
          </div>
        )}
      </span>
    );
  };

  const peerPage = (node: TreeNode): Peer => ({
    id: node.id,
    label: node.title || '未命名笔记',
    onSelect: () => navigate(urls.page(node.id))
  });
  const levelFor = (node: TreeNode, next?: TreeNode) => next
    ? { peers: siblingsOf(tree, next.id).map(peerPage), peerTitle: '同级笔记', activePeerId: next.id }
    : { peers: childrenOf(tree, node.id).map(peerPage), peerTitle: '子页面' };
  const toCrumb = (node: TreeNode, next?: TreeNode, current = false): Crumb => ({
    key: node.id,
    label: node.title || '未命名笔记',
    current,
    onNavigate: () => navigate(urls.page(node.id)),
    canNewNote: true,
    newNoteParentId: node.id,
    ...levelFor(node, next)
  });

  const renderChain = (chain: TreeNode[]) => {
    if (chain.length <= 3) {
      return <>{chain.map((node, idx) => toCrumb(node, chain[idx + 1], idx === chain.length - 1)).map((c) => renderCrumb(c))}</>;
    }
    const last = chain[chain.length - 1];
    const hidden = chain.slice(1, -1);
    const ellipsis: Crumb = {
      key: 'ellipsis',
      label: '…',
      onNavigate: () => navigate(urls.page(last.id)),
      peerTitle: '上级路径',
      peers: hidden.map(peerPage),
      canNewNote: true,
      newNoteParentId: hidden[0]?.parentPageId
    };
    return <>{[toCrumb(chain[0], hidden[0]), ellipsis, toCrumb(last, undefined, true)].map((c) => renderCrumb(c))}</>;
  };

  return (
    <div className="kb-toolbar">
      <div className="kb-toolbar-inner">
        <div className="crumbs">
          {space && (
            <>
              <span className={`crumb-host crumb-root${openCrumb === 'spaces' ? ' open' : ''}`}>
                <button
                  className={`crumb-arrow${openCrumb === 'spaces' ? ' open' : ''}`}
                  title="切换空间"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => { placePop(e); setOpenCrumb(openCrumb === 'spaces' ? null : 'spaces'); }}
                ><ChevronRight size={12} /></button>
                {openCrumb === 'spaces' && (
                  <div className="crumb-pop" style={popPos}>
                    <div className="crumb-pop-head">切换空间</div>
                    {spaces.map((sp) => (
                      <button
                        key={sp.id}
                        className={`crumb-pop-item${sp.id === space.id ? ' active' : ''}`}
                        onClick={() => { setOpenCrumb(null); onSwitchSpace?.(sp.id); }}
                      >{sp.name}</button>
                    ))}
                    <div className="crumb-pop-sep" />
                    <button className="crumb-pop-item" onClick={() => { setOpenCrumb(null); onCreateSpace?.(); }}>
                      <Plus size={13} /> 新建空间
                    </button>
                    <button className="crumb-pop-item" onClick={() => { setOpenCrumb(null); onOpenKbSettings?.(); }}>
                      <Settings2 size={13} /> 知识库设置
                    </button>
                  </div>
                )}
              </span>
              {renderCrumb({
                key: `space:${space.id}`,
                label: space.name,
                onNavigate: () => navigate(urls.spaceHome(space.workspaceId, space.id)),
                peerTitle: '顶层笔记',
                peers: crumbChain.length ? siblingsOf(tree, crumbChain[0].id).map(peerPage) : topLevelOf(tree).map(peerPage),
                activePeerId: crumbChain[0]?.id,
                canNewNote: true
              })}
            </>
          )}
          {route === 'page' && pageId && crumbChain.length > 0 ? (
            renderChain(crumbChain)
          ) : route !== 'home' && crumbTail ? (
            <span className="crumb-current">{crumbTail}</span>
          ) : null}
        </div>

        <div className="kb-toolbar-actions">
          {status.hasPage && (
            <>
              <button className="kb-meta kb-version-btn" title="版本历史" style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer' }} onClick={() => status.onRevisionHistory?.()}>
                {status.contentVersion !== undefined ? `v${status.contentVersion}` : '版本历史'}
              </button>
              {status.llmStatus && (
                <span className="kb-meta">{` · ${LLM_STATUS_LABEL[status.llmStatus] ?? status.llmStatus}`}</span>
              )}
              <SaveIndicator state={status.saveState} />
              <span className="kb-tool-sep" />
              {/* Labels stay fixed-width (always "收藏", never "取消收藏") so
                  toggling favourite cannot make the row jump. */}
              <button className={`kb-tool${status.favorite ? ' on' : ''}`} title={status.favorite ? '取消收藏' : '收藏'}
                aria-label={status.favorite ? '取消收藏' : '收藏'} onClick={() => status.onToggleFavorite?.()}>
                <Star size={14} fill={status.favorite ? 'currentColor' : 'none'} />
                <span className="kb-tool-label">收藏</span>
              </button>
              <button className="kb-tool" title="分享" aria-label="分享" onClick={() => status.onShare?.()}>
                <Share2 size={14} /><span className="kb-tool-label">分享</span>
              </button>

              <div className="more-menu" ref={moreRef}>
                <button className="kb-tool kb-more" title="更多操作" aria-label="更多操作"
                  aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}>
                  <MoreHorizontal size={16} />
                  <span className="kb-tool-label">更多</span>
                  {fullWidth && <i className="kb-more-dot" aria-hidden="true" />}
                </button>
                {moreOpen && (
                  <div className="more-pop kb-more-menu">
                    {/* Full width is a MODE, so expose it as a switch rather than
                        a one-shot action button. Keeps the menu open so the state
                        change is visible; click outside to dismiss. */}
                    <button className="more-item kb-switch-row" role="switch" aria-checked={fullWidth}
                      title="去掉正文 820px 宽度上限" onClick={onToggleFullWidth}>
                      <Maximize2 size={14} />
                      <span className="kb-switch-label">全宽模式</span>
                      <span className={`kb-switch${fullWidth ? ' on' : ''}`} aria-hidden="true"><i /></span>
                    </button>
                    <div className="more-sep" />
                    <button className="more-item" onClick={() => { setMoreOpen(false); status.onExport?.(); }}>
                      <Download size={14} /> 导出 Markdown
                    </button>
                    <button className="more-item" onClick={() => { setMoreOpen(false); status.onImport?.(); }}>
                      <Upload size={14} /> 导入 Markdown
                    </button>
                    <button className="more-item" onClick={() => { setMoreOpen(false); status.onPrint?.(); }}>
                      <Printer size={14} /> 打印 / 导出 PDF
                    </button>
                    <button className="more-item" onClick={() => { setMoreOpen(false); status.onRevisionHistory?.(); }}>
                      <History size={14} /> 版本历史
                    </button>
                    <button className="more-item" onClick={() => { setMoreOpen(false); status.onArchive?.(); }}>
                      <Archive size={14} /> 归档笔记
                    </button>
                    <div className="more-sep" />
                    <button className="more-item danger" onClick={() => { setMoreOpen(false); status.onDelete?.(); }}>
                      <Trash2 size={14} /> 删除笔记
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
          {/* When the panel is open it has its own close button; only expose
              the toolbar affordance once it has been collapsed. */}
          {showRightPanel && !rightOpen && onToggleRight && (
            <button
              ref={rightToggleRef}
              className="kb-tool panel-toggle"
              title="展开目录"
              aria-label="展开目录"
              onClick={onToggleRight}
            >
              <PanelRight size={14} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
