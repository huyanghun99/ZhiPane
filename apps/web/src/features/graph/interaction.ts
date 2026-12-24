import type { Point, Transform } from './geometry';

/** Screen-pixel threshold; intentionally independent of zoom. */
export const DRAG_THRESHOLD_PX = 5;

export type GestureMode = 'node' | 'pan' | 'edge';

export interface PointerInfo {
  pointerType: string;
  button: number;
  isPrimary: boolean;
}

export interface Gesture {
  pointerId: number;
  mode: GestureMode;
  targetId: string | null;
  startX: number;
  startY: number;
  /** Position of the node center at pointerdown. */
  nodeStart: Point | null;
  /** nodeStart - pointerGraph: keeps the node from jumping to the pointer. */
  grabOffset: Point;
  startTf: Transform;
  dragging: boolean;
  /** Pinned state of the node before this gesture, so cancel can restore it. */
  wasPinned: boolean;
}

export function isPrimaryButton(e: PointerInfo): boolean {
  if (e.pointerType === 'mouse') return e.button === 0 && (e.isPrimary !== false);
  return e.isPrimary !== false && e.button === 0;
}

export function screenDistance(g: Pick<Gesture, 'startX' | 'startY'>, clientX: number, clientY: number): number {
  return Math.hypot(clientX - g.startX, clientY - g.startY);
}

export function isDragThresholdCrossed(
  g: Pick<Gesture, 'startX' | 'startY'>,
  clientX: number,
  clientY: number,
  threshold = DRAG_THRESHOLD_PX
): boolean {
  return screenDistance(g, clientX, clientY) >= threshold;
}

export function beginGesture(params: {
  pointerId: number;
  mode: GestureMode;
  targetId: string | null;
  clientX: number;
  clientY: number;
  pointerGraph: Point | null;
  nodeStart: Point | null;
  startTf: Transform;
  wasPinned?: boolean;
}): Gesture {
  const grabOffset: Point = params.pointerGraph && params.nodeStart
    ? { x: params.nodeStart.x - params.pointerGraph.x, y: params.nodeStart.y - params.pointerGraph.y }
    : { x: 0, y: 0 };
  return {
    pointerId: params.pointerId,
    mode: params.mode,
    targetId: params.targetId,
    startX: params.clientX,
    startY: params.clientY,
    nodeStart: params.nodeStart,
    grabOffset,
    startTf: params.startTf,
    dragging: false,
    wasPinned: params.wasPinned ?? false
  };
}

/** Node center from the current pointer graph position minus the grab offset. */
export function nodePositionFromGesture(g: Gesture, pointerGraph: Point): Point {
  return { x: pointerGraph.x + g.grabOffset.x, y: pointerGraph.y + g.grabOffset.y };
}

/** Camera pan uses screen-pixel deltas from the gesture origin. */
export function panTransformFromGesture(g: Gesture, clientX: number, clientY: number): Transform {
  return {
    ...g.startTf,
    x: g.startTf.x + (clientX - g.startX),
    y: g.startTf.y + (clientY - g.startY)
  };
}

/** Only a gesture that stayed below the threshold may select / open on release. */
export function shouldHandleClick(
  g: Gesture | null,
  pointerId: number,
  clientX: number,
  clientY: number,
  threshold = DRAG_THRESHOLD_PX
): boolean {
  return !!g && g.pointerId === pointerId && !g.dragging && !isDragThresholdCrossed(g, clientX, clientY, threshold);
}
