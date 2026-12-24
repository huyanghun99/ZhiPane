import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState
} from 'react';
import {
  type GEdge, type GNode, type Selection, RELATION_LABEL, DIRECTED_RELATIONS
} from './types';
import {
  MAX_ZOOM, MIN_ZOOM, type Point, type Transform,
  clientToGraphFromMatrix, clientToGraphFromRect, computeFit,
  edgePathData, graphBounds, nodeBox, parallelCurveOffset,
  pointOnQuadratic, quadraticControl, truncateLabel, trimEdgeEndpoints
} from './geometry';
import {
  DRAG_THRESHOLD_PX, beginGesture, isDragThresholdCrossed, isPrimaryButton,
  nodePositionFromGesture, panTransformFromGesture, shouldHandleClick, type Gesture
} from './interaction';
import { GraphLayout, browserFrameDriver } from './layout';

export interface GraphCanvasHandle {
  fit(): void;
  zoomBy(factor: number): void;
  relayout(): void;
  unpinAll(): void;
}

interface GraphCanvasProps {
  nodes: GNode[];
  edges: GEdge[];
  selection: Selection;
  onSelect: (sel: Selection) => void;
  onOpenPage: (id: string, chunkId?: string) => void;
  onOpenTopic?: (id: string) => void;
  onPinnedChange: (ids: string[]) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onFitFeedback?: (tooLarge: boolean) => void;
  /** When set, centers the camera on this node once it appears. */
  focusNodeId?: string | null;
}

const FIT_MARGIN = 48;
const EDGE_HIT_PX = 12;

export const GraphCanvas = forwardRef<GraphCanvasHandle, GraphCanvasProps>(function GraphCanvas({
  nodes, edges, selection, onSelect, onOpenPage, onOpenTopic,
  onPinnedChange, onDragStateChange, onFitFeedback, focusNodeId
}, ref) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const groupRef = useRef<SVGGElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const sizeRef = useRef(size);
  const [tf, setTf] = useState<Transform>({ x: 0, y: 0, k: 1 });
  const tfRef = useRef(tf);
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  const [hoverNode, setHoverNode] = useState<string | null>(null);
  const [, setFrame] = useState(0);
  const didInitialFit = useRef(false);
  const didFocusNode = useRef<string | null>(null);

  const updateTf = useCallback((next: Transform) => {
    tfRef.current = next;
    setTf(next);
  }, []);

  const layoutRef = useRef<GraphLayout | null>(null);
  if (!layoutRef.current) {
    layoutRef.current = new GraphLayout({
      width: size.w,
      height: size.h,
      driver: browserFrameDriver,
      onFrame: () => setFrame((f) => f + 1)
    });
  }
  const layout = layoutRef.current;

  // Stable callback refs so layout/frame effects never depend on parent renders.
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onOpenPageRef = useRef(onOpenPage);
  onOpenPageRef.current = onOpenPage;
  const onOpenTopicRef = useRef(onOpenTopic);
  onOpenTopicRef.current = onOpenTopic;
  const onPinnedChangeRef = useRef(onPinnedChange);
  onPinnedChangeRef.current = onPinnedChange;
  const onFitFeedbackRef = useRef(onFitFeedback);
  onFitFeedbackRef.current = onFitFeedback;
  const onDragStateChangeRef = useRef(onDragStateChange);
  onDragStateChangeRef.current = onDragStateChange;
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const toGraph = useCallback((clientX: number, clientY: number): Point => {
    const g = groupRef.current;
    if (g && typeof g.getScreenCTM === 'function') {
      const ctm = g.getScreenCTM();
      if (ctm) {
        const p = clientToGraphFromMatrix(clientX, clientY, ctm);
        if (p) return p;
      }
    }
    const rect = svgRef.current?.getBoundingClientRect() ?? { left: 0, top: 0, width: sizeRef.current.w, height: sizeRef.current.h };
    return clientToGraphFromRect(clientX, clientY, rect, tfRef.current);
  }, []);

  const fit = useCallback(() => {
    const bounds = graphBounds(nodesRef.current.map((n) => n.id), layout.positions, layout.geoms);
    const result = computeFit(bounds, sizeRef.current, FIT_MARGIN);
    updateTf(result.transform);
    onFitFeedbackRef.current?.(result.tooLarge);
  }, [layout, updateTf]);

  const zoomBy = useCallback((factor: number) => {
    const t = tfRef.current;
    const k2 = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, t.k * factor));
    const cx = sizeRef.current.w / 2;
    const cy = sizeRef.current.h / 2;
    updateTf({ k: k2, x: cx - (cx - t.x) * (k2 / t.k), y: cy - (cy - t.y) * (k2 / t.k) });
  }, [updateTf]);

  const relayout = useCallback(() => {
    layout.relayout();
    onPinnedChangeRef.current([]);
  }, [layout]);

  const unpinAll = useCallback(() => {
    for (const p of layout.positions.values()) p.fixed = false;
    onPinnedChangeRef.current([]);
    layout.requestDraw();
  }, [layout]);

  useImperativeHandle(ref, () => ({ fit, zoomBy, relayout, unpinAll }), [fit, zoomBy, relayout, unpinAll]);

  // ResizeObserver only updates the available size and camera anchor; it never
  // reheats the whole simulation (opening a 320px detail panel must not reflow).
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const apply = (w: number, h: number) => {
      if (w <= 0 || h <= 0) return;
      // Keep the camera transform unchanged: opening a 320px detail panel
      // simply narrows the visible canvas on the right without moving any
      // already-visible node (reading area stays stable).
      const next = { w, h };
      sizeRef.current = next;
      setSize(next);
      layout.setViewport(w, h);
      layout.requestDraw();
    };
    const ro = new ResizeObserver(() => apply(el.clientWidth, el.clientHeight));
    ro.observe(el);
    apply(el.clientWidth, el.clientHeight);
    return () => ro.disconnect();
  }, [layout, updateTf]);

  // Topology / geometry sync. Evidence, status or confidence changes with the
  // same topology leave positions and camera untouched.
  useEffect(() => {
    layout.sync(nodes, edges);
    onPinnedChangeRef.current(layout.pinnedIds());
    if (!didInitialFit.current && nodes.length > 0) {
      didInitialFit.current = true;
      fit();
    }
  }, [layout, nodes, edges]);

  useEffect(() => () => layout.stop(), [layout]);

  // Focus an explicitly chosen center node once when requested.
  useEffect(() => {
    if (!focusNodeId || didFocusNode.current === focusNodeId) return;
    const p = layout.positions.get(focusNodeId);
    if (!p) return;
    didFocusNode.current = focusNodeId;
    const t = tfRef.current;
    updateTf({ ...t, x: sizeRef.current.w / 2 - p.x * t.k, y: sizeRef.current.h / 2 - p.y * t.k });
  }, [focusNodeId, layout, updateTf]);

  // Wheel zoom anchored at the pointer (native listener so preventDefault works).
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const t = tfRef.current;
      const factor = e.deltaY < 0 ? 1.1 : 0.9;
      const k2 = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, t.k * factor));
      updateTf({ k: k2, x: mx - (mx - t.x) * (k2 / t.k), y: my - (my - t.y) * (k2 / t.k) });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [updateTf]);

  const releaseCapture = useCallback((pointerId: number) => {
    try {
      if (svgRef.current?.hasPointerCapture(pointerId)) svgRef.current.releasePointerCapture(pointerId);
    } catch { /* capture already lost */ }
  }, []);

  const cancelGesture = useCallback(() => {
    const g = gestureRef.current;
    if (!g) return;
    gestureRef.current = null;
    onDragStateChangeRef.current?.(false);
    releaseCapture(g.pointerId);
    if (g.mode === 'node' && g.targetId && g.nodeStart) {
      const p = layout.positions.get(g.targetId);
      if (p) {
        p.x = g.nodeStart.x;
        p.y = g.nodeStart.y;
        p.vx = 0;
        p.vy = 0;
        p.fixed = g.wasPinned;
      }
      layout.reheat(0.3);
    }
    onPinnedChangeRef.current(layout.pinnedIds());
  }, [layout, releaseCapture]);

  // Window blur and Esc cancel an in-flight gesture; otherwise Esc closes details.
  useEffect(() => {
    const onBlur = () => cancelGesture();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (gestureRef.current) {
        e.preventDefault();
        cancelGesture();
      } else {
        onSelectRef.current(null);
      }
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [cancelGesture]);

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!isPrimaryButton(e)) return;
    const el = e.target as Element;
    const nodeEl = el.closest('[data-node-id]');
    const edgeEl = el.closest('[data-edge-id]');
    let gesture: Gesture;
    if (nodeEl) {
      const id = nodeEl.getAttribute('data-node-id')!;
      const p = layout.positions.get(id);
      if (!p) return;
      const pointerGraph = toGraph(e.clientX, e.clientY);
      gesture = beginGesture({
        pointerId: e.pointerId, mode: 'node', targetId: id,
        clientX: e.clientX, clientY: e.clientY,
        pointerGraph, nodeStart: { x: p.x, y: p.y },
        startTf: tfRef.current, wasPinned: !!p.fixed
      });
      p.fixed = true;
      p.vx = 0;
      p.vy = 0;
    } else if (edgeEl) {
      gesture = beginGesture({
        pointerId: e.pointerId, mode: 'edge', targetId: edgeEl.getAttribute('data-edge-id'),
        clientX: e.clientX, clientY: e.clientY,
        pointerGraph: null, nodeStart: null, startTf: tfRef.current
      });
    } else {
      gesture = beginGesture({
        pointerId: e.pointerId, mode: 'pan', targetId: null,
        clientX: e.clientX, clientY: e.clientY,
        pointerGraph: null, nodeStart: null, startTf: tfRef.current
      });
    }
    gestureRef.current = gesture;
    try { svgRef.current?.setPointerCapture(e.pointerId); } catch { /* unsupported */ }
    e.preventDefault();
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    if (!g.dragging && !isDragThresholdCrossed(g, e.clientX, e.clientY, DRAG_THRESHOLD_PX)) return;
    if (!g.dragging) onDragStateChangeRef.current?.(true);
    g.dragging = true;
    if (g.mode === 'node' && g.targetId) {
      const pointerGraph = toGraph(e.clientX, e.clientY);
      layout.dragNode(g.targetId, nodePositionFromGesture(g, pointerGraph));
      onPinnedChangeRef.current(layout.pinnedIds());
    } else if (g.mode === 'pan') {
      updateTf(panTransformFromGesture(g, e.clientX, e.clientY));
    }
  };

  const finishGesture = (e: React.PointerEvent<SVGSVGElement>, cancelled = false) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    gestureRef.current = null;
    onDragStateChangeRef.current?.(false);
    releaseCapture(e.pointerId);
    if (cancelled) {
      cancelGesture();
      return;
    }
    if (!g.dragging) {
      if (g.mode === 'node' && g.targetId) {
        const p = layout.positions.get(g.targetId);
        if (p) p.fixed = g.wasPinned;
      }
      if (shouldHandleClick(g, e.pointerId, e.clientX, e.clientY)) {
        if (g.mode === 'node' && g.targetId) onSelectRef.current({ kind: 'node', id: g.targetId });
        else if (g.mode === 'edge' && g.targetId) onSelectRef.current({ kind: 'edge', id: g.targetId });
        else onSelectRef.current(null);
      }
      onPinnedChangeRef.current(layout.pinnedIds());
    } else if (g.mode === 'node') {
      onPinnedChangeRef.current(layout.pinnedIds());
    }
  };

  const openNode = useCallback((id: string) => {
    const n = nodesRef.current.find((x) => x.id === id);
    if (!n) return;
    onSelectRef.current({ kind: 'node', id });
    if (n.type === 'page') onOpenPageRef.current(id);
    else if (n.type === 'topic') onOpenTopicRef.current?.(id);
  }, []);

  // Derived highlight sets (one-hop neighbors for a selected node).
  const { neighborNodes, neighborEdges } = useMemo(() => {
    const nn = new Set<string>();
    const ne = new Set<string>();
    if (selection?.kind === 'node') {
      nn.add(selection.id);
      for (const e of edges) {
        if (e.source === selection.id || e.target === selection.id) {
          ne.add(e.id);
          nn.add(e.source);
          nn.add(e.target);
        }
      }
    } else if (selection?.kind === 'edge') {
      const e = edges.find((x) => x.id === selection.id);
      if (e) { ne.add(e.id); nn.add(e.source); nn.add(e.target); }
    }
    return { neighborNodes: nn, neighborEdges: ne };
  }, [selection, edges]);

  // Stable parallel-edge grouping so curves never swap on data refresh.
  const edgeCurves = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const e of edges) {
      const key = [e.source, e.target].sort().join('|');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(e.id);
    }
    for (const ids of groups.values()) ids.sort();
    const offsets = new Map<string, number>();
    for (const ids of groups.values()) {
      ids.forEach((id, i) => offsets.set(id, parallelCurveOffset(i, ids.length)));
    }
    return offsets;
  }, [edges]);

  const hitWidth = EDGE_HIT_PX / tf.k;
  const showNodeLabels = tf.k >= 0.65 || nodes.length <= 16;

  return (
    <div className="graph-stage" ref={stageRef}>
      <svg
        ref={svgRef}
        width={size.w}
        height={size.h}
        className="graph-svg"
        style={{ display: nodes.length ? 'block' : 'none' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishGesture(e)}
        onPointerCancel={(e) => finishGesture(e, true)}
        onLostPointerCapture={(e) => {
          if (gestureRef.current?.pointerId === e.pointerId) cancelGesture();
        }}
        onDoubleClick={(e) => {
          const id = (e.target as Element).closest('[data-node-id]')?.getAttribute('data-node-id');
          if (id) { e.stopPropagation(); openNode(id); }
        }}
      >
        <defs>
          <marker id="graph-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 9 5 L 0 9 z" className="graph-arrow-head" />
          </marker>
        </defs>
        <g ref={groupRef} transform={`translate(${tf.x},${tf.y}) scale(${tf.k})`}>
          {edges.map((e) => {
            const a = layout.positions.get(e.source), b = layout.positions.get(e.target);
            const ga = layout.geoms.get(e.source), gb = layout.geoms.get(e.target);
            if (!a || !b || !ga || !gb) return null;
            const { start, end } = trimEdgeEndpoints(a, b, ga, gb);
            const offset = edgeCurves.get(e.id) ?? 0;
            const control = offset !== 0 ? quadraticControl(start, end, offset) : null;
            const d = edgePathData(start, control, end);
            const mid = pointOnQuadratic(start, control, end, 0.5);
            const isSel = selection?.kind === 'edge' && selection.id === e.id;
            const isHover = hoverEdge === e.id;
            const dimmed = (neighborEdges.size > 0 && !neighborEdges.has(e.id)) && !isHover;
            const directed = DIRECTED_RELATIONS.has(e.relationType);
            const showLabel = isSel || isHover;
            return (
              <g
                key={e.id}
                data-edge-id={e.id}
                className={`gedge status-${e.status} ${isSel ? 'active' : ''} ${dimmed ? 'dimmed' : ''}`}
                onPointerEnter={() => setHoverEdge(e.id)}
                onPointerLeave={() => setHoverEdge((cur) => (cur === e.id ? null : cur))}
                tabIndex={0}
                role="button"
                aria-label={`${RELATION_LABEL[e.relationType] ?? e.relationType} 关系`}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    onSelectRef.current({ kind: 'edge', id: e.id });
                  }
                }}
              >
                <path d={d} className="gedge-hit" strokeWidth={hitWidth} fill="none" />
                <path d={d} className="gedge-line" fill="none" markerEnd={directed ? 'url(#graph-arrow)' : undefined} />
                {showLabel && (
                  <text x={mid.x} y={mid.y} className="gedge-label" textAnchor="middle" dy="-4">
                    {RELATION_LABEL[e.relationType] ?? e.relationType}
                  </text>
                )}
              </g>
            );
          })}
          {nodes.map((n) => {
            const p = layout.positions.get(n.id);
            const g = layout.geoms.get(n.id);
            if (!p || !g) return null;
            const isSel = selection?.kind === 'node' && selection.id === n.id;
            const isHover = hoverNode === n.id;
            const isNeighbor = neighborNodes.has(n.id);
            const dimmed = neighborNodes.size > 0 && !isNeighbor && !isHover;
            const pinned = !!p.fixed;
            const box = nodeBox(p, g);
            const showLabel = showNodeLabels || isSel || isNeighbor || isHover;
            return (
              <g
                key={n.id}
                data-node-id={n.id}
                className={`gnode ${n.type} ${isSel ? 'selected' : ''} ${pinned ? 'pinned' : ''} ${dimmed ? 'dimmed' : ''}`}
                transform={`translate(${p.x},${p.y})`}
                tabIndex={0}
                role="button"
                aria-label={`${n.label}（${n.type === 'page' ? '笔记' : n.type === 'topic' ? '主题' : '实体'}）`}
                onPointerEnter={() => setHoverNode(n.id)}
                onPointerLeave={() => setHoverNode((cur) => (cur === n.id ? null : cur))}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    if (ev.key === 'Enter') openNode(n.id);
                    else onSelectRef.current({ kind: 'node', id: n.id });
                  }
                }}
              >
                <title>{n.label}</title>
                <rect
                  x={-g.width / 2} y={-g.height / 2}
                  width={g.width} height={g.height} rx={g.rx}
                  className="gnode-shape"
                />
                <circle cx={-g.width / 2 + 13} cy={0} r={4} className="gnode-icon" />
                {showLabel && (
                  <text className="gnode-label" textAnchor="start" x={-g.width / 2 + 23} y={4}>
                    {truncateLabel(n.label, g.width)}
                  </text>
                )}
                {pinned && <circle cx={g.width / 2 - 6} cy={-g.height / 2 + 6} r={3} className="gnode-pin-dot" />}
                <rect
                  x={box.left - p.x} y={box.top - p.y}
                  width={box.width} height={box.height} rx={g.rx}
                  className="gnode-hit"
                />
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
});
