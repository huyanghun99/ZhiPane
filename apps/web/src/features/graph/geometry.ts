import type { GNode } from './types';

export interface Point { x: number; y: number }
export interface Transform { x: number; y: number; k: number }
export interface NodeGeometry { width: number; height: number; rx: number }
export interface Rect {
  left: number; top: number; right: number; bottom: number;
  width: number; height: number; cx: number; cy: number;
}
export interface SvgRectLike { left: number; top: number; width: number; height: number }
/** 2D affine matrix, matching the a..f fields of DOMMatrix / SVGMatrix. */
export interface MatrixLike { a: number; b: number; c: number; d: number; e: number; f: number }

export const NODE_HEIGHT = 38;
export const NODE_MIN_WIDTH = 100;
export const NODE_MAX_WIDTH = 160;
export const NODE_ICON_SPACE = 28;
export const NODE_CHAR_WIDTH = 12;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 3;

/** Estimate the rendered width of a mixed CJK / Latin string at the card font size. */
export function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    // CJK and full-width punctuation take roughly one em; ASCII about 0.58 em.
    width += ch.charCodeAt(0) > 0x2e80 ? NODE_CHAR_WIDTH : NODE_CHAR_WIDTH * 0.58;
  }
  return width;
}

/** A single source of truth for visual size, hit area and collision box. */
export function nodeGeometry(node: Pick<GNode, 'type' | 'label'>): NodeGeometry {
  const width = Math.min(
    NODE_MAX_WIDTH,
    Math.max(NODE_MIN_WIDTH, Math.ceil(estimateTextWidth(node.label) + NODE_ICON_SPACE + 14))
  );
  return { width, height: NODE_HEIGHT, rx: 9 };
}

/** Single-line label fitting inside the card width, with an ellipsis when needed. */
export function truncateLabel(label: string, width: number): string {
  const budget = Math.max(20, width - NODE_ICON_SPACE - 10);
  if (estimateTextWidth(label) <= budget) return label;
  const ellipsis = '…';
  const ellipsisWidth = estimateTextWidth(ellipsis);
  let out = '';
  let used = 0;
  for (const ch of label) {
    const cw = estimateTextWidth(ch);
    if (used + cw + ellipsisWidth > budget) break;
    out += ch;
    used += cw;
  }
  return (out || label.slice(0, 1)) + ellipsis;
}

export function nodeBox(pos: Point, geom: NodeGeometry): Rect {
  const hw = geom.width / 2;
  const hh = geom.height / 2;
  return {
    left: pos.x - hw, top: pos.y - hh, right: pos.x + hw, bottom: pos.y + hh,
    width: geom.width, height: geom.height, cx: pos.x, cy: pos.y
  };
}

export function rectsOverlap(a: Rect, b: Rect, padding = 0): boolean {
  const eps = 1e-6;
  return a.left < b.right + padding - eps &&
    a.right > b.left - padding + eps &&
    a.top < b.bottom + padding - eps &&
    a.bottom > b.top - padding + eps;
}

/**
 * Iteratively push overlapping cards apart using their *next* positions.
 * Pinned nodes never move; the movable side absorbs the whole correction.
 * Returns true when any overlap remained after the iterations.
 */
export function resolveCollisions(
  positions: Map<string, Point>,
  geoms: Map<string, NodeGeometry>,
  ids: string[],
  pinned: ReadonlySet<string>,
  padding = 16,
  iterations = 4
): boolean {
  const next = new Map<string, Point>();
  for (const id of ids) {
    const p = positions.get(id);
    if (p) next.set(id, { x: p.x, y: p.y });
  }
  let hadOverlap = false;
  for (let iter = 0; iter < iterations; iter++) {
    let overlap = false;
    for (let i = 0; i < ids.length; i++) {
      const aId = ids[i]!;
      const a = next.get(aId);
      const ga = geoms.get(aId);
      if (!a || !ga) continue;
      for (let j = i + 1; j < ids.length; j++) {
        const bId = ids[j]!;
        const b = next.get(bId);
        const gb = geoms.get(bId);
        if (!b || !gb) continue;
        const ba = nodeBox(a, ga);
        const bb = nodeBox(b, gb);
        if (!rectsOverlap(ba, bb, padding)) continue;
        overlap = true;
        const aFixed = pinned.has(aId);
        const bFixed = pinned.has(bId);
        if (aFixed && bFixed) continue;

        // Minimum translation along the axis of least penetration.
        const overlapX = (ga.width + gb.width) / 2 + padding - Math.abs(a.x - b.x);
        const overlapY = (ga.height + gb.height) / 2 + padding - Math.abs(a.y - b.y);
        let dx = 0, dy = 0;
        if (overlapX < overlapY) {
          const sign = Math.abs(a.x - b.x) < 0.01 ? 1 : (a.x >= b.x ? 1 : -1);
          dx = sign * overlapX;
        } else {
          const sign = Math.abs(a.y - b.y) < 0.01 ? 1 : (a.y >= b.y ? 1 : -1);
          dy = sign * overlapY;
        }
        if (aFixed) {
          b.x -= dx; b.y -= dy;
        } else if (bFixed) {
          a.x += dx; a.y += dy;
        } else {
          a.x += dx / 2; a.y += dy / 2;
          b.x -= dx / 2; b.y -= dy / 2;
        }
      }
    }
    hadOverlap = overlap;
    if (!overlap) break;
  }
  // Commit solved x/y back onto the original position objects so velocity and
  // pinned flags are never dropped.
  for (const [id, p] of next) {
    const target = positions.get(id);
    if (target) { target.x = p.x; target.y = p.y; }
  }
  if (!hadOverlap) return false;
  for (let i = 0; i < ids.length; i++) {
    const a = next.get(ids[i]!), ga = geoms.get(ids[i]!);
    if (!a || !ga) continue;
    for (let j = i + 1; j < ids.length; j++) {
      const b = next.get(ids[j]!), gb = geoms.get(ids[j]!);
      if (b && gb && rectsOverlap(nodeBox(a, ga), nodeBox(b, gb), padding)) return true;
    }
  }
  return false;
}

export function graphBounds(
  ids: string[],
  positions: ReadonlyMap<string, Point>,
  geoms: ReadonlyMap<string, NodeGeometry>
): Rect | null {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const id of ids) {
    const p = positions.get(id);
    const g = geoms.get(id);
    if (!p || !g) continue;
    const box = nodeBox(p, g);
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.right);
    bottom = Math.max(bottom, box.bottom);
  }
  if (!Number.isFinite(left)) return null;
  const width = Math.max(1, right - left);
  const height = Math.max(1, bottom - top);
  return { left, top, right, bottom, width, height, cx: (left + right) / 2, cy: (top + bottom) / 2 };
}

/** Compute a camera transform that fits `bounds` into the available viewport. */
export function computeFit(
  bounds: Rect | null,
  viewport: { w: number; h: number },
  margin = 48,
  minK = MIN_ZOOM,
  maxK = MAX_ZOOM
): { transform: Transform; tooLarge: boolean; empty: boolean } {
  const vw = Math.max(1, viewport.w - margin * 2);
  const vh = Math.max(1, viewport.h - margin * 2);
  if (!bounds || vw <= 0 || vh <= 0) {
    return { transform: { x: 0, y: 0, k: 1 }, tooLarge: false, empty: true };
  }
  const rawK = Math.min(vw / bounds.width, vh / bounds.height);
  const k = Math.min(maxK, Math.max(minK, rawK));
  const tooLarge = rawK < minK;
  return {
    transform: {
      k,
      x: viewport.w / 2 - bounds.cx * k,
      y: viewport.h / 2 - bounds.cy * k
    },
    tooLarge,
    empty: false
  };
}

/** Preferred conversion when the transform group exposes an invertible screen CTM. */
export function invertMatrix(m: MatrixLike): MatrixLike | null {
  const det = m.a * m.d - m.b * m.c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return null;
  return {
    a: m.d / det,
    b: -m.b / det,
    c: -m.c / det,
    d: m.a / det,
    e: (m.c * m.f - m.d * m.e) / det,
    f: (m.b * m.e - m.a * m.f) / det
  };
}

export function transformPoint(m: MatrixLike, p: Point): Point {
  return {
    x: m.a * p.x + m.c * p.y + m.e,
    y: m.b * p.x + m.d * p.y + m.f
  };
}

export function clientToGraphFromMatrix(clientX: number, clientY: number, screenCtm: MatrixLike): Point | null {
  const inv = invertMatrix(screenCtm);
  return inv ? transformPoint(inv, { x: clientX, y: clientY }) : null;
}

/** Fallback conversion when no CTM is available; never combine with the CTM path. */
export function clientToGraphFromRect(
  clientX: number,
  clientY: number,
  svgRect: SvgRectLike,
  tf: Transform
): Point {
  return {
    x: (clientX - svgRect.left - tf.x) / tf.k,
    y: (clientY - svgRect.top - tf.y) / tf.k
  };
}

/** Intersect a ray from a card's center towards `other` with its box boundary. */
export function trimToBoundary(from: Point, towards: Point, geom: NodeGeometry): Point {
  const dx = towards.x - from.x;
  const dy = towards.y - from.y;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return from;
  const hw = geom.width / 2;
  const hh = geom.height / 2;
  const tx = Math.abs(dx) > 1e-6 ? hw / Math.abs(dx) : Infinity;
  const ty = Math.abs(dy) > 1e-6 ? hh / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty);
  return { x: from.x + dx * t, y: from.y + dy * t };
}

export function trimEdgeEndpoints(
  a: Point, b: Point, ga: NodeGeometry, gb: NodeGeometry
): { start: Point; end: Point } {
  return { start: trimToBoundary(a, b, ga), end: trimToBoundary(b, a, gb) };
}

/** Stable signed curvature offset for parallel edges sharing the same endpoints. */
export function parallelCurveOffset(index: number, count: number, spacing = 26): number {
  if (count <= 1) return 0;
  const centered = index - (count - 1) / 2;
  return centered * spacing;
}

export function quadraticControl(start: Point, end: Point, offset: number): Point {
  const mx = (start.x + end.x) / 2;
  const my = (start.y + end.y) / 2;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy) || 1;
  return { x: mx - (dy / len) * offset, y: my + (dx / len) * offset };
}

export function edgePathData(start: Point, control: Point | null, end: Point): string {
  return control
    ? `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`
    : `M ${start.x} ${start.y} L ${end.x} ${end.y}`;
}

export function pointOnQuadratic(start: Point, control: Point | null, end: Point, t = 0.5): Point {
  if (!control) return { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  const u = 1 - t;
  return {
    x: u * u * start.x + 2 * u * t * control.x + t * t * end.x,
    y: u * u * start.y + 2 * u * t * control.y + t * t * end.y
  };
}
