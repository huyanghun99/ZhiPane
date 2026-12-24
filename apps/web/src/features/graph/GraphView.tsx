import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, api } from '../../api';
import { useAdaptivePolling } from '../../hooks/useAdaptivePolling';
import {
  AlertCircle, Layers, Maximize2, Network, PinOff, RefreshCw,
  Search, Shuffle, X, ZoomIn, ZoomOut
} from 'lucide-react';
import { GraphCanvas, type GraphCanvasHandle } from './GraphCanvas';
import { EvidenceCard } from './EvidenceCard';
import { NodeDetail } from './NodeDetail';
import {
  EMPTY_GRAPH, type GraphData, type Selection, type SpaceLike, canEditSpaceRole
} from './types';

export interface GraphViewProps {
  space: SpaceLike;
  onOpenPage: (id: string, chunkId?: string) => void;
  /** Wiki tab can pass a callback to open the selected topic directly. */
  onOpenTopic?: (id: string) => void;
  /** Optional center node for a one-hop local graph. */
  center?: { type: 'page' | 'topic' | 'entity'; id: string } | null;
}

const DEFAULT_EDGE_LIMIT = 100;
const EXPANDED_EDGE_LIMIT = 300;

function NetworkIcon() {
  return <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><circle cx={12} cy={5} r={2} /><circle cx={5} cy={19} r={2} /><circle cx={19} cy={19} r={2} /><path d="M12 7v4M12 11l-5 6M12 11l5 6" /></svg>;
}

export function GraphView({ space, onOpenPage, onOpenTopic, center }: GraphViewProps) {
  const qc = useQueryClient();
  const canvasRef = useRef<GraphCanvasHandle | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [tooLarge, setTooLarge] = useState(false);
  const [findText, setFindText] = useState('');
  const [findOpen, setFindOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [activeCenter, setActiveCenter] = useState<GraphViewProps['center']>(center ?? null);

  // Adaptive, visibility-aware polling; paused while a drag is active so
  // incoming topology is never merged mid-gesture. Writes invalidate directly.
  const refetchInterval = useAdaptivePolling({ enabled: !dragging, idleMs: 20000, activeMs: 8000 });

  const limit = expanded ? EXPANDED_EDGE_LIMIT : DEFAULT_EDGE_LIMIT;
  const queryKey = activeCenter
    ? ['graph', 'around', space.id, activeCenter.type, activeCenter.id]
    : ['graph', space.id, limit];
  const query = useQuery<GraphData>({
    queryKey,
    queryFn: ({ signal }) => api<GraphData>(
      activeCenter
        ? `/api/graph/around-${activeCenter.type}/${activeCenter.id}`
        : `/api/graph/space/${space.id}?limit=${limit}`,
      { signal }
    ),
    refetchInterval,
    retry: 1
  });

  // Permission loss must not keep showing an old space's graph.
  const forbidden = query.error instanceof ApiError && query.error.status === 403;
  const data = forbidden ? EMPTY_GRAPH : (query.data ?? EMPTY_GRAPH);
  const nodes = data.nodes ?? [];
  const edges = data.edges ?? [];
  const canEdit = space.role === undefined ? true : canEditSpaceRole(space.role);

  // Only store IDs in selection; derive the object from the fresh query result
  // and close the detail if the object was deleted.
  useEffect(() => {
    if (!selection) return;
    const exists = selection.kind === 'node'
      ? nodes.some((n) => n.id === selection.id)
      : edges.some((e) => e.id === selection.id);
    if (!exists) setSelection(null);
  }, [selection, nodes, edges]);

  // Switching space must not carry over the previous space's selection/tool state.
  useEffect(() => {
    setSelection(null);
    setPinnedIds([]);
    setTooLarge(false);
    setFindOpen(false);
    setFindText('');
    setExpanded(false);
    setActiveCenter(center ?? null);
  }, [space.id, center]);

  const labelOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const n of nodes) m.set(n.id, n.label);
    return m;
  }, [nodes]);

  const selectedEdge = selection?.kind === 'edge'
    ? edges.find((e) => e.id === selection.id) ?? null
    : null;
  const selectedNode = selection?.kind === 'node'
    ? nodes.find((n) => n.id === selection.id) ?? null
    : null;

  const onPinnedChange = useCallback((ids: string[]) => setPinnedIds(ids), []);

  const findMatches = useMemo(() => {
    const q = findText.trim().toLowerCase();
    if (!q) return [];
    return nodes.filter((n) => n.label.toLowerCase().includes(q)).slice(0, 8);
  }, [findText, nodes]);

  const refresh = () => void qc.invalidateQueries({ queryKey: ['graph', space.id] });
  const focusOneHop = (node: GraphData['nodes'][number]) => {
    setActiveCenter({ type: node.type, id: node.id });
    setSelection({ kind: 'node', id: node.id });
  };
  const resetScope = () => { setActiveCenter(null); setExpanded(false); };

  return (
    <div className="graph-view">
      <div className="graph-toolbar">
        <span className="graph-title"><NetworkIcon /> 知识图谱</span>
        <span className="muted small">{nodes.length} 节点 · {edges.length} 关系</span>
        <div className="spacer" />
        <button className="icon-btn" title="按标题定位" aria-label="按标题定位" onClick={() => setFindOpen((v) => !v)}><Search size={15} /></button>
        <button className="icon-btn" title="适应视图" aria-label="适应视图" onClick={() => canvasRef.current?.fit()}><Maximize2 size={15} /></button>
        <button className="icon-btn" title="放大" aria-label="放大" onClick={() => canvasRef.current?.zoomBy(1.15)}><ZoomIn size={15} /></button>
        <button className="icon-btn" title="缩小" aria-label="缩小" onClick={() => canvasRef.current?.zoomBy(0.87)}><ZoomOut size={15} /></button>
        <button className="icon-btn" title="整理布局（仅调整视图位置，不改变知识关系）" aria-label="整理布局" onClick={() => canvasRef.current?.relayout()}><Shuffle size={15} /></button>
        {pinnedIds.length > 0 && (
          <button className="icon-btn" title={`解除固定（${pinnedIds.length}）`} aria-label="解除固定" onClick={() => canvasRef.current?.unpinAll()}><PinOff size={15} /></button>
        )}
        <button className="icon-btn" title="刷新" aria-label="刷新" onClick={refresh}><RefreshCw size={15} /></button>
      </div>

      {(data.truncated || tooLarge || activeCenter || expanded) && (
        <div className="graph-notice" role="status">
          <span>当前显示部分关联{data.truncated ? '' : '（一跳局部图）'}</span>
          {selectedNode && !activeCenter && (
            <button className="link-btn" onClick={() => focusOneHop(selectedNode)}>以此节点看一跳</button>
          )}
          {data.truncated && !expanded && !activeCenter && (
            <button className="link-btn" onClick={() => setExpanded(true)}>继续展开</button>
          )}
          {(activeCenter || expanded) && (
            <button className="link-btn" onClick={resetScope}>缩小范围</button>
          )}
          {tooLarge && <span className="muted small">· 图谱范围较大，已限制最小缩放</span>}
        </div>
      )}

      {query.isError && (nodes.length === 0 || forbidden ? (
        <div className="graph-error" role="alert">
          <AlertCircle size={28} />
          <p>{forbidden ? '没有该空间的访问权限' : '图谱加载失败'}：{query.error instanceof Error ? query.error.message : '请求失败'}</p>
          {!forbidden && <button className="primary sm" onClick={refresh}>重试</button>}
        </div>
      ) : (
        <div className="graph-notice warn" role="status">
          后台刷新失败，保留当前图谱 · <button className="link-btn" onClick={refresh}>重试</button>
        </div>
      ))}

      {findOpen && (
        <div className="graph-find">
          <Search size={14} />
          <input
            autoFocus
            placeholder="按标题定位节点…"
            value={findText}
            onChange={(e) => setFindText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.stopPropagation(); setFindOpen(false); }
              else if (e.key === 'Enter' && findMatches[0]) setSelection({ kind: 'node', id: findMatches[0].id });
            }}
          />
          <button className="icon-btn" onClick={() => setFindOpen(false)}><X size={14} /></button>
          {findMatches.length > 0 && (
            <div className="graph-find-list">
              {findMatches.map((n) => (
                <button key={n.id} onClick={() => setSelection({ kind: 'node', id: n.id })}>
                  {n.type === 'topic' ? <Layers size={12} /> : <Network size={12} />}
                  <span>{n.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="graph-stage-wrap">
        <GraphCanvas
          ref={canvasRef}
          nodes={nodes}
          edges={edges}
          selection={selection}
          onSelect={setSelection}
          onOpenPage={onOpenPage}
          onOpenTopic={onOpenTopic}
          onPinnedChange={onPinnedChange}
          onDragStateChange={setDragging}
          onFitFeedback={setTooLarge}
        />
        {query.isLoading && <div className="graph-loading"><RefreshCw className="spin" size={22} /></div>}
        {!query.isLoading && nodes.length === 0 && !query.isError && (
          <div className="graph-empty">
            <Network size={40} />
            <p>图谱暂无数据</p>
            <span className="muted small">前往「LLM Wiki」点击「重新生成」，即可从笔记中提炼主题与关联并构建图谱。</span>
          </div>
        )}
      </div>

      {selectedNode && (
        <NodeDetail
          node={selectedNode}
          nodes={nodes}
          edges={edges}
          onSelectEdge={(id) => setSelection({ kind: 'edge', id })}
          onOpenPage={onOpenPage}
          onOpenTopic={onOpenTopic}
          onClose={() => setSelection(null)}
        />
      )}

      {selectedEdge && (
        <EvidenceCard
          key={selectedEdge.id}
          edge={selectedEdge}
          spaceId={space.id}
          sourceLabel={labelOf.get(selectedEdge.source) ?? selectedEdge.source}
          targetLabel={labelOf.get(selectedEdge.target) ?? selectedEdge.target}
          canEdit={canEdit}
          onOpenPage={onOpenPage}
          onClose={() => setSelection(null)}
        />
      )}
    </div>
  );
}
