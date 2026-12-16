import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Copy, Download, FileText, FilePlus, FolderInput, Share2, Trash2, Pencil
} from 'lucide-react';
import { api } from '../api';
import type { TreeNode } from '../types';

export type PageAction = 'rename' | 'move' | 'copy' | 'share' | 'export' | 'delete' | 'createChild';

/**
 * Floating page action menu (Phase 6 — task 3).
 *
 * Opened by right-clicking a tree row or clicking its "⋯" button. Renders a
 * positioned popover with the full page-operation set; the parent owns the
 * actual behaviour so this stays a pure presentation surface.
 */
export function PageActionMenu({
  page,
  x,
  y,
  onAction,
  onClose
}: {
  page: TreeNode;
  x: number;
  y: number;
  onAction: (action: PageAction, page: TreeNode) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const onScroll = () => onClose();
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onScroll);
    };
  }, [onClose]);

  const left = Math.min(x, window.innerWidth - 210);
  const top = Math.min(y, window.innerHeight - 280);

  const item = (action: PageAction, icon: React.ReactNode, label: string, danger = false) => (
    <button
      className={`ctx-item${danger ? ' danger' : ''}`}
      onClick={() => { onAction(action, page); onClose(); }}
    >
      {icon}<span>{label}</span>
    </button>
  );

  return (
    <div ref={ref} className="ctx-menu" style={{ left, top }} role="menu">
      {item('createChild', <FilePlus size={14} />, '创建子页面')}
      {item('rename', <Pencil size={14} />, '重命名')}
      {item('move', <FolderInput size={14} />, '移动到')}
      {item('copy', <Copy size={14} />, '复制')}
      {item('share', <Share2 size={14} />, '分享')}
      {item('export', <Download size={14} />, '导出 Markdown')}
      <div className="ctx-sep" />
      {item('delete', <Trash2 size={14} />, '删除', true)}
    </div>
  );
}

/** "移动到" target picker — supports cross-space and cross-workspace moves. */
export function MovePageDialog({
  page,
  tree,
  workspaces,
  onClose,
  onMove
}: {
  page: TreeNode;
  tree: TreeNode[];
  workspaces: Array<{ id: string; name: string }>;
  onClose: () => void;
  onMove: (parentPageId: string | null, spaceId: string) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState(page.workspaceId);
  const [spaceId, setSpaceId] = useState(page.spaceId);

  const { data: spacesData, isLoading: spacesLoading } = useQuery<{
    spaces: Array<{ id: string; name: string }>;
  }>({
    queryKey: ['spaces', workspaceId],
    queryFn: () => api(`/api/spaces?workspaceId=${workspaceId}`),
    enabled: !!workspaceId
  });
  const spaces = spacesData?.spaces ?? [];

  useEffect(() => {
    if (spaces.length && !spaces.some((s) => s.id === spaceId)) setSpaceId(spaces[0].id);
  }, [spaces, spaceId]);

  const { data: targetTreeData, isLoading: treeLoading } = useQuery<{ tree: TreeNode[] }>({
    queryKey: ['page-tree', spaceId],
    queryFn: () => api(`/api/pages/tree?spaceId=${spaceId}`),
    enabled: !!spaceId
  });

  // Only ban the source subtree when staying in the same space; in another
  // space every target page is a legal parent.
  const banned = useMemo(() => {
    const set = new Set<string>();
    if (spaceId !== page.spaceId) return set;
    set.add(page.id);
    const collect = (nodes: TreeNode[]) => {
      for (const n of nodes) { set.add(n.id); collect(n.children); }
    };
    collect(page.children);
    return set;
  }, [page, spaceId]);

  const flat = useMemo(() => {
    const out: { node: TreeNode; depth: number }[] = [];
    const walk = (nodes: TreeNode[], depth: number) => {
      for (const n of nodes) {
        if (!banned.has(n.id)) out.push({ node: n, depth });
        walk(n.children, depth + 1);
      }
    };
    walk(targetTreeData?.tree ?? tree, 0);
    return out;
  }, [banned, targetTreeData, tree]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const busy = spacesLoading || treeLoading;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal move-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>移动「{page.title || '未命名笔记'}」到</span>
          <button className="modal-close" onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          <div className="move-scope-row">
            <label>
              知识库
              <select value={workspaceId} onChange={(e) => { setWorkspaceId(e.target.value); setSpaceId(''); }}>
                {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            </label>
            <label>
              空间
              <select value={spaceId} onChange={(e) => setSpaceId(e.target.value)} disabled={!spaces.length}>
                {spaces.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
          </div>
          <button className="move-target root" disabled={busy || !spaceId} onClick={() => onMove(null, spaceId)}>
            <FileText size={14} /> （移至该空间根级）
          </button>
          <div className="move-list">
            {busy && <div className="muted small">加载目标空间目录…</div>}
            {!busy && flat.map(({ node: n, depth }) => (
              <button
                key={n.id}
                className="move-target"
                style={{ paddingLeft: 12 + depth * 16 }}
                onClick={() => onMove(n.id, spaceId)}
              >
                {depth > 0 && <span className="move-indent" aria-hidden />}
                <FileText size={14} /> {n.title || '未命名笔记'}
              </button>
            ))}
            {!busy && flat.length === 0 && <div className="muted small">该空间没有其他可用位置</div>}
          </div>
        </div>
      </div>
    </div>
  );
}
