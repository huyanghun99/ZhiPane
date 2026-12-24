import type { GEdge, GNode } from './types';
import {
  type NodeGeometry, type Point,
  nodeGeometry, resolveCollisions
} from './geometry';

export interface P {
  x: number; y: number; vx: number; vy: number;
  /** Manually pinned in the current view (never persisted). */
  fixed?: boolean;
}

export interface FrameDriver {
  request(cb: () => void): number;
  cancel(id: number): void;
}

export const browserFrameDriver: FrameDriver = {
  request: (cb) => requestAnimationFrame(cb),
  cancel: (id) => cancelAnimationFrame(id)
};

const MIN_ALPHA = 0.02;
const COLLISION_PADDING = 16;
const REST_LENGTH = 135;

export function topologySignature(nodes: GNode[], edges: GEdge[]): string {
  const nodeIds = nodes.map((n) => n.id).sort().join(',');
  const edgeIds = edges.map((e) => `${e.id}:${e.source}>${e.target}:${e.relationType}`).sort().join(',');
  return `${nodeIds}|${edgeIds}`;
}

export function geometrySignature(nodes: GNode[]): string {
  return nodes.map((n) => `${n.id}:${n.type}:${n.label}`).sort().join(',');
}

/**
 * Force layout with a single-frame scheduler. `onFrame` is the only signal that
 * triggers a React redraw, so mutating positions alone never leaves stale SVG.
 */
export class GraphLayout {
  readonly positions = new Map<string, P>();
  readonly geoms = new Map<string, NodeGeometry>();
  alpha = 0;
  private frame: number | null = null;
  private pendingDraw = false;
  private nodes: GNode[] = [];
  private edges: GEdge[] = [];
  private w: number;
  private h: number;
  private driver: FrameDriver;
  private onFrame: () => void;
  private topoSig = '';
  private geomSig = '';
  private rand: () => number;

  constructor(opts: {
    width: number;
    height: number;
    onFrame: () => void;
    driver?: FrameDriver;
    random?: () => number;
  }) {
    this.w = opts.width;
    this.h = opts.height;
    this.onFrame = opts.onFrame;
    this.driver = opts.driver ?? browserFrameDriver;
    this.rand = opts.random ?? Math.random;
  }

  get active(): boolean { return this.frame !== null; }
  get activeFrame(): number | null { return this.frame; }

  setViewport(w: number, h: number): void {
    this.w = w;
    this.h = h;
  }

  /** Sync topology + geometry. Returns whether a reheat is warranted. */
  sync(nodes: GNode[], edges: GEdge[]): { topologyChanged: boolean; geometryChanged: boolean } {
    const topoSig = topologySignature(nodes, edges);
    const geomSig = geometrySignature(nodes);
    const topologyChanged = topoSig !== this.topoSig;
    const geometryChanged = geomSig !== this.geomSig;
    this.topoSig = topoSig;
    this.geomSig = geomSig;
    this.nodes = nodes;
    this.edges = edges;

    this.geoms.clear();
    for (const n of nodes) this.geoms.set(n.id, nodeGeometry(n));

    const ids = new Set(nodes.map((n) => n.id));
    for (const k of [...this.positions.keys()]) if (!ids.has(k)) this.positions.delete(k);

    const edgeIds = new Set(edges.map((e) => e.id));
    const adjacency = new Map<string, string[]>();
    for (const e of edges) {
      if (!edgeIds.has(e.id)) continue;
      if (!adjacency.has(e.source)) adjacency.set(e.source, []);
      if (!adjacency.has(e.target)) adjacency.set(e.target, []);
      adjacency.get(e.source)!.push(e.target);
      adjacency.get(e.target)!.push(e.source);
    }

    // Place brand-new nodes next to an already positioned neighbor, never on
    // top of an existing node and never at a random spot far from their context.
    let added = false;
    for (const n of nodes) {
      if (this.positions.has(n.id)) continue;
      const neighbors = (adjacency.get(n.id) ?? [])
        .map((id) => this.positions.get(id))
        .filter((p): p is P => !!p);
      let x: number, y: number;
      if (neighbors.length > 0) {
        const anchor = neighbors[Math.floor(this.rand() * neighbors.length)]!;
        const angle = this.rand() * Math.PI * 2;
        const dist = 120 + this.rand() * 40;
        x = anchor.x + Math.cos(angle) * dist;
        y = anchor.y + Math.sin(angle) * dist;
      } else {
        const angle = this.rand() * Math.PI * 2;
        const radius = 70 + this.rand() * 120;
        x = this.w / 2 + Math.cos(angle) * radius;
        y = this.h / 2 + Math.sin(angle) * radius;
      }
      this.positions.set(n.id, { x, y, vx: 0, vy: 0 });
      added = true;
    }

    if (added || topologyChanged) this.reheat(0.9);
    else if (geometryChanged) this.reheat(0.3);
    return { topologyChanged, geometryChanged };
  }

  /** Schedule at most one active animation frame. */
  private schedule(): void {
    if (this.frame !== null) return;
    this.frame = this.driver.request(() => this.tick());
  }

  /** Wake up a stopped (or running) simulation. */
  reheat(value = 0.6): void {
    this.alpha = Math.max(this.alpha, value);
    this.pendingDraw = true;
    this.schedule();
  }

  /** Request a single redraw without heating the simulation (e.g. camera / drag). */
  requestDraw(): void {
    this.pendingDraw = true;
    this.schedule();
  }

  stop(): void {
    if (this.frame !== null) this.driver.cancel(this.frame);
    this.frame = null;
    this.alpha = 0;
    this.pendingDraw = false;
  }

  /** One simulation frame. Exposed for deterministic tests. */
  tick(): void {
    this.frame = null;
    if (this.alpha >= MIN_ALPHA) {
      this.simulate();
      this.alpha *= 0.96;
      if (this.alpha < MIN_ALPHA) this.alpha = 0;
      this.pendingDraw = true;
    } else {
      this.alpha = 0;
    }
    if (this.pendingDraw) {
      this.pendingDraw = false;
      this.onFrame();
    }
    if (this.alpha >= MIN_ALPHA) this.schedule();
  }

  private simulate(): void {
    const arr = this.nodes
      .map((n) => this.positions.get(n.id))
      .filter((p): p is P => !!p);
    const pinned = new Set(this.nodes.filter((n) => this.positions.get(n.id)?.fixed).map((n) => n.id));
    const avgSize = arr.length
      ? arr.reduce((sum, _, i) => sum + (this.geoms.get(this.nodes[i]!.id)?.width ?? 120), 0) / arr.length
      : 120;

    // Size-aware repulsion keeps centers apart in proportion to card width.
    const repulse = (avgSize * avgSize) * 0.16;
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i]!, b = arr[j]!;
        let dx = a.x - b.x, dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) { dx = this.rand() - 0.5; dy = this.rand() - 0.5; d2 = dx * dx + dy * dy + 0.01; }
        const d = Math.sqrt(d2);
        const f = repulse / d2;
        const fx = (dx / d) * f, fy = (dy / d) * f;
        a.vx += fx; a.vy += fy; b.vx -= fx; b.vy -= fy;
      }
    }
    for (const e of this.edges) {
      const a = this.positions.get(e.source), b = this.positions.get(e.target);
      if (!a || !b) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy) || 1;
      const f = 0.02 * (d - REST_LENGTH);
      const fx = (dx / d) * f, fy = (dy / d) * f;
      a.vx += fx; a.vy += fy; b.vx -= fx; b.vy -= fy;
    }
    for (const n of this.nodes) {
      const p = this.positions.get(n.id);
      if (!p) continue;
      p.vx += (this.w / 2 - p.x) * 0.0025;
      p.vy += (this.h / 2 - p.y) * 0.0025;
      if (p.fixed) { p.vx = 0; p.vy = 0; continue; }
      p.vx *= 0.84; p.vy *= 0.84;
      p.x += p.vx * this.alpha;
      p.y += p.vy * this.alpha;
    }
    resolveCollisions(this.positions, this.geoms, this.nodes.map((n) => n.id), pinned, COLLISION_PADDING);
  }

  setPinned(id: string, pinned: boolean): void {
    const p = this.positions.get(id);
    if (!p || p.fixed === pinned) return;
    p.fixed = pinned;
    if (pinned) { p.vx = 0; p.vy = 0; }
    this.reheat(0.45);
  }

  pinnedIds(): string[] {
    return [...this.positions.entries()].filter(([, p]) => p.fixed).map(([id]) => id);
  }

  /** Organize layout: clear manual pins in this view and recompute positions. */
  relayout(): void {
    for (const p of this.positions.values()) { p.fixed = false; p.vx = 0; p.vy = 0; }
    this.reheat(0.95);
  }

  /** Place a dragged node directly and wake the simulation so neighbors avoid it. */
  dragNode(id: string, pos: Point): void {
    const p = this.positions.get(id);
    if (!p) return;
    p.x = pos.x;
    p.y = pos.y;
    p.vx = 0;
    p.vy = 0;
    p.fixed = true;
    this.reheat(0.25);
  }
}
