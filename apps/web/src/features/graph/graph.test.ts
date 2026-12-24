import { describe, expect, it } from 'vitest';
import {
  clientToGraphFromMatrix, clientToGraphFromRect, computeFit, graphBounds,
  nodeBox, nodeGeometry, rectsOverlap, resolveCollisions, truncateLabel,
  type MatrixLike, type NodeGeometry, type Point
} from './geometry';
import {
  DRAG_THRESHOLD_PX, beginGesture, isDragThresholdCrossed, isPrimaryButton,
  nodePositionFromGesture, panTransformFromGesture, shouldHandleClick
} from './interaction';
import { GraphLayout, type FrameDriver } from './layout';
import {
  initEdgeDraft, setDraftConfidence, setDraftRelation, syncDraftFromEdge, describeEvidence
} from './evidence';
import type { GEdge, GNode } from './types';

const node = (id: string, label: string, type: GNode['type'] = 'page'): GNode => ({ id, label, type });
const edge = (id: string, source: string, target: string, extra: Partial<GEdge> = {}): GEdge => ({
  id, source, target, relationType: 'related', confidence: 70, status: 'suggested', evidence: {}, ...extra
});

/* ---------------------------------------------------------- G1: coordinates ---- */
describe('client -> graph coordinate conversion', () => {
  const tf = { x: 120, y: -40, k: 1.5 };
  const svgRect = { left: 256, top: 92, width: 900, height: 600 };

  it('subtracts a non-zero canvas offset before pan and zoom', () => {
    expect(clientToGraphFromRect(256 + 120 + 1.5 * 30, 92 - 40 + 1.5 * 50, svgRect, tf))
      .toEqual({ x: 30, y: 50 });
    expect(clientToGraphFromRect(256, 92, svgRect, tf))
      .toEqual({ x: -80, y: 26.666666666666668 });
  });

  it('does not double-subtract the transform when using the screen CTM', () => {
    // screen = translate(256,92) * translate(120,-40) * scale(1.5)
    const ctm: MatrixLike = { a: 1.5, b: 0, c: 0, d: 1.5, e: 376, f: 52 };
    const clientX = 376 + 1.5 * 30;
    const clientY = 52 + 1.5 * 50;
    const viaMatrix = clientToGraphFromMatrix(clientX, clientY, ctm)!;
    expect(viaMatrix.x).toBeCloseTo(30, 6);
    expect(viaMatrix.y).toBeCloseTo(50, 6);
    // Both methods must agree on the same point.
    const viaRect = clientToGraphFromRect(clientX, clientY, svgRect, tf);
    expect(viaMatrix.x).toBeCloseTo(viaRect.x, 6);
    expect(viaMatrix.y).toBeCloseTo(viaRect.y, 6);
  });

  it('returns null for a singular matrix instead of producing NaN', () => {
    expect(clientToGraphFromMatrix(10, 20, { a: 0, b: 0, c: 0, d: 0, e: 1, f: 1 })).toBeNull();
  });

  it('agrees across zoom levels 0.3, 1 and 2.5 with panel offset', () => {
    for (const k of [0.3, 1, 2.5]) {
      const t = { x: 64, y: 35, k };
      const target = { x: -18.5, y: 42.25 };
      const clientX = svgRect.left + t.x + target.x * k;
      const clientY = svgRect.top + t.y + target.y * k;
      const got = clientToGraphFromRect(clientX, clientY, svgRect, t);
      expect(got.x).toBeCloseTo(target.x, 6);
      expect(got.y).toBeCloseTo(target.y, 6);
    }
  });
});

/* ---------------------------------------------------------- G1: gesture ------- */
describe('pointer gesture rules', () => {
  it('only accepts primary mouse button', () => {
    expect(isPrimaryButton({ pointerType: 'mouse', button: 0, isPrimary: true })).toBe(true);
    expect(isPrimaryButton({ pointerType: 'mouse', button: 2, isPrimary: true })).toBe(false);
    expect(isPrimaryButton({ pointerType: 'touch', button: 0, isPrimary: false })).toBe(false);
  });

  it('keeps the grab offset so the node never jumps to the pointer', () => {
    const g = beginGesture({
      pointerId: 1, mode: 'node', targetId: 'n1',
      clientX: 300, clientY: 200,
      pointerGraph: { x: 40, y: 30 },
      nodeStart: { x: 10, y: 12 },
      startTf: { x: 0, y: 0, k: 1 }
    });
    expect(g.grabOffset).toEqual({ x: -30, y: -18 });
    expect(nodePositionFromGesture(g, { x: 40, y: 30 })).toEqual({ x: 10, y: 12 });
    expect(nodePositionFromGesture(g, { x: 55, y: 80 })).toEqual({ x: 25, y: 62 });
  });

  it('uses a fixed screen-pixel threshold independent of zoom', () => {
    const g = beginGesture({
      pointerId: 2, mode: 'node', targetId: 'n1',
      clientX: 100, clientY: 100, pointerGraph: { x: 0, y: 0 },
      nodeStart: { x: 0, y: 0 }, startTf: { x: 0, y: 0, k: 0.3 }
    });
    expect(isDragThresholdCrossed(g, 103, 103)).toBe(false);
    expect(isDragThresholdCrossed(g, 100 + DRAG_THRESHOLD_PX, 100)).toBe(true);
    expect(isDragThresholdCrossed(g, 100, 100 + DRAG_THRESHOLD_PX)).toBe(true);
  });

  it('suppresses the click of a drag but keeps the next normal click', () => {
    const g = beginGesture({
      pointerId: 3, mode: 'node', targetId: 'n1',
      clientX: 100, clientY: 100, pointerGraph: { x: 0, y: 0 },
      nodeStart: { x: 0, y: 0 }, startTf: { x: 0, y: 0, k: 1 }
    });
    // Not dragged yet: a small click is valid.
    expect(shouldHandleClick(g, 3, 102, 100)).toBe(true);
    // Once dragged, releasing far away must not select.
    g.dragging = true;
    expect(shouldHandleClick(g, 3, 180, 120)).toBe(false);
    // Next gesture with a fresh pointerdown still works.
    const next = beginGesture({
      pointerId: 4, mode: 'node', targetId: 'n2',
      clientX: 220, clientY: 220, pointerGraph: { x: 0, y: 0 },
      nodeStart: { x: 0, y: 0 }, startTf: { x: 0, y: 0, k: 1 }
    });
    expect(shouldHandleClick(next, 4, 221, 220)).toBe(true);
    expect(shouldHandleClick(next, 3, 221, 220)).toBe(false);
  });

  it('pans by screen pixels from gesture origin', () => {
    const g = beginGesture({
      pointerId: 5, mode: 'pan', targetId: null,
      clientX: 100, clientY: 100, pointerGraph: null,
      nodeStart: null, startTf: { x: 20, y: -10, k: 2 }
    });
    expect(panTransformFromGesture(g, 140, 130)).toEqual({ x: 60, y: 20, k: 2 });
  });
});

/* ----------------------------------------------------------- G1/G2: layout ----- */
function fakeDriver() {
  const queue = new Map<number, () => void>();
  let nextId = 1;
  let cancelled = 0;
  const driver: FrameDriver = {
    request: (cb) => { const id = nextId++; queue.set(id, cb); return id; },
    cancel: (id) => { queue.delete(id); cancelled++; }
  };
  const flush = () => {
    const pending = [...queue.entries()];
    queue.clear();
    for (const [, cb] of pending) cb();
    return pending.length;
  };
  return { driver, flush, pending: () => queue.size, cancelled: () => cancelled };
}

describe('layout scheduler', () => {
  const nodes: GNode[] = [node('a', '笔记 Alpha'), node('b', '主题 Beta', 'topic')];
  const edges: GEdge[] = [edge('e1', 'a', 'b')];

  it('restarts after cooling with at most one active loop and redraws on drag', () => {
    const frames = fakeDriver();
    let draws = 0;
    const layout = new GraphLayout({
      width: 800, height: 600, driver: frames.driver,
      onFrame: () => { draws++; }
    });
    layout.sync(nodes, edges);
    expect(layout.active).toBe(true);
    expect(frames.pending()).toBe(1);

    // Run to natural stop.
    let guard = 0;
    while (layout.active && guard++ < 500) frames.flush();
    expect(layout.active).toBe(false);
    expect(layout.alpha).toBe(0);
    expect(frames.pending()).toBe(0);
    expect(draws).toBeGreaterThan(10);

    // Drag on a stopped simulation must schedule exactly one frame, not N.
    const before = draws;
    layout.dragNode('a', { x: 250, y: 260 });
    expect(layout.active).toBe(true);
    expect(frames.pending()).toBe(1);
    frames.flush();
    expect(layout.positions.get('a')!.x).toBeCloseTo(250, 3);
    expect(draws).toBe(before + 1);

    // Repeated reheats while a frame is pending never accumulate loops.
    layout.reheat(0.6);
    layout.reheat(0.8);
    layout.dragNode('b', { x: 400, y: 300 });
    expect(frames.pending()).toBe(1);
    frames.flush();
    expect(frames.pending()).toBeLessThanOrEqual(1);

    layout.stop();
    expect(layout.active).toBe(false);
    expect(frames.pending()).toBe(0);
  });

  it('does not reset positions when topology is unchanged (evidence/status only)', () => {
    const frames = fakeDriver();
    const layout = new GraphLayout({
      width: 800, height: 600, driver: frames.driver, onFrame: () => {}
    });
    layout.sync(nodes, edges);
    layout.stop();
    layout.positions.get('a')!.x = 321;
    layout.positions.get('a')!.y = 123;

    const updatedEdges = [edge('e1', 'a', 'b', { status: 'confirmed', confidence: 99 })];
    const res = layout.sync(nodes, updatedEdges);
    expect(res.topologyChanged).toBe(false);
    expect(layout.active).toBe(false);
    expect(layout.positions.get('a')).toMatchObject({ x: 321, y: 123 });
  });

  it('keeps pinned nodes fixed while others avoid them, and relayout unpins', () => {
    const frames = fakeDriver();
    const layout = new GraphLayout({
      width: 800, height: 600, driver: frames.driver, onFrame: () => {}, random: () => 0.5
    });
    layout.sync(nodes, edges);
    layout.setPinned('a', true);
    layout.positions.get('a')!.x = 400;
    layout.positions.get('a')!.y = 300;
    layout.positions.get('b')!.x = 402;
    layout.positions.get('b')!.y = 302;
    layout.reheat(0.8);
    for (let i = 0; i < 60; i++) frames.flush();
    expect(layout.positions.get('a')!.x).toBe(400);
    expect(layout.positions.get('a')!.y).toBe(300);
    const ba = nodeBox(layout.positions.get('b')!, layout.geoms.get('b')!);
    const bb = nodeBox(layout.positions.get('a')!, layout.geoms.get('a')!);
    expect(rectsOverlap(ba, bb, 8)).toBe(false);
    layout.relayout();
    expect(layout.pinnedIds()).toEqual([]);
    layout.stop();
  });
});

/* ------------------------------------------------------------ G2: geometry ----- */
describe('card geometry, collision and fit', () => {
  const cards = ['短', '一个非常非常长的中文标题应当被折叠并计入碰撞几何', 'API design notes'];

  it('uses one geometry for visual, hit and collision sizes and truncates long titles', () => {
    for (const label of cards) {
      const g = nodeGeometry(node('n', label));
      expect(g.width).toBeGreaterThanOrEqual(100);
      expect(g.width).toBeLessThanOrEqual(160);
      expect(g.height).toBe(38);
      const shown = truncateLabel(label, g.width);
      expect(shown.endsWith('…') || shown === label).toBe(true);
    }
  });

  it('resolves overlaps for different card sizes with padding', () => {
    const ns = cards.map((l, i) => node(`n${i}`, l));
    const geoms = new Map<string, NodeGeometry>(ns.map((n) => [n.id, nodeGeometry(n)]));
    const positions = new Map<string, Point>(ns.map((n, i) => [n.id, { x: 200 + i * 3, y: 200 }]));
    const stillOverlapping = resolveCollisions(positions, geoms, ns.map((n) => n.id), new Set(), 16, 24);
    expect(stillOverlapping).toBe(false);
    for (let i = 0; i < ns.length; i++) {
      for (let j = i + 1; j < ns.length; j++) {
        expect(rectsOverlap(
          nodeBox(positions.get(`n${i}`)!, geoms.get(`n${i}`)!),
          nodeBox(positions.get(`n${j}`)!, geoms.get(`n${j}`)!),
          8
        )).toBe(false);
      }
    }
  });

  it('fits bounds of empty, single-node, long-title and narrow containers', () => {
    const empty = computeFit(null, { w: 800, h: 600 });
    expect(empty).toMatchObject({ empty: true, transform: { x: 0, y: 0, k: 1 } });

    const single = [node('a', '一个非常非常长的中文标题应当被折叠并计入碰撞几何')];
    const geoms = new Map(single.map((n) => [n.id, nodeGeometry(n)]));
    const positions = new Map([['a', { x: 400, y: 300 }]]);
    const one = computeFit(graphBounds(['a'], positions, geoms), { w: 800, h: 600 });
    expect(one.empty).toBe(false);
    expect(one.tooLarge).toBe(false);
    expect(one.transform.k).toBe(3); // clamped to maxK for a single small card
    const box = nodeBox(positions.get('a')!, geoms.get('a')!);
    expect(one.transform.x + box.left * one.transform.k).toBeGreaterThanOrEqual(0);
    expect(one.transform.x + box.right * one.transform.k).toBeLessThanOrEqual(800);

    const wide = new Map([
      ['a', { x: -5000, y: 0 }],
      ['b', { x: 5000, y: 0 }]
    ]);
    geoms.set('b', nodeGeometry(node('b', 'B')));
    const huge = computeFit(graphBounds(['a', 'b'], wide, geoms), { w: 320, h: 200 }, 24, 0.25, 3);
    expect(huge.tooLarge).toBe(true);
    expect(huge.transform.k).toBe(0.25);

    const narrow = computeFit(graphBounds(['a'], positions, geoms), { w: 40, h: 600 }, 48);
    expect(Number.isFinite(narrow.transform.x)).toBe(true);
    expect(narrow.transform.k).toBeGreaterThanOrEqual(0.25);
  });
});

/* ------------------------------------------------------------ G1: form draft --- */
describe('edge form draft isolation', () => {
  const a = edge('A', 'x', 'y', { relationType: 'related', confidence: 60 });
  const b = edge('B', 'y', 'z', { relationType: 'covers', confidence: 80 });

  it('never writes A draft into B when switching relationships', () => {
    let draft = initEdgeDraft(a);
    draft = setDraftRelation(draft, 'references');
    draft = setDraftConfidence(draft, 15);
    expect(draft).toMatchObject({ relationType: 'references', confidence: 15, dirty: { relationType: true, confidence: true } });

    // Keyed remount creates a fresh draft for B.
    const bDraft = initEdgeDraft(b);
    expect(bDraft).toMatchObject({ relationType: 'covers', confidence: 80, dirty: { relationType: false, confidence: false } });
    const saved = { edgeId: 'B', relationType: bDraft.relationType, confidence: bDraft.confidence };
    expect(saved).toEqual({ edgeId: 'B', relationType: 'covers', confidence: 80 });
    expect(saved).not.toMatchObject({ relationType: 'references', confidence: 15 });
  });

  it('background refresh syncs only unmodified fields', () => {
    let draft = initEdgeDraft(a);
    draft = setDraftRelation(draft, 'references');
    const refreshed = edge('A', 'x', 'y', { relationType: 'derived', confidence: 95 });
    draft = syncDraftFromEdge(draft, refreshed);
    expect(draft.relationType).toBe('references'); // user draft preserved
    expect(draft.confidence).toBe(95);             // untouched field synced
  });

  it('describes evidence with clickable sources and admits missing provenance', () => {
    const withSources = edge('E', 'x', 'y', {
      evidence: { source: 'shared-evidence', sharedPages: ['p1', 'p2'] }
    });
    const s = describeEvidence(withSources, '主题 A', '主题 B');
    expect(s.headline).toContain('共同引用');
    expect(s.sources.map((x) => x.pageId)).toEqual(['p1', 'p2']);

    const noSource = describeEvidence(edge('F', 'x', 'y'), '主题 A', '主题 B');
    expect(noSource.sources).toEqual([]);
    expect(noSource.headline).toContain('主题 A');
  });
});
