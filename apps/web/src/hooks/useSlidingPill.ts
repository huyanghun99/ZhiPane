import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

/**
 * Measures the active tab in a segmented control and exposes the transform /
 * width for a single sliding pill element. One surface translates between
 * tabs instead of per-button backgrounds flickering on each click.
 */
export function useSlidingPill(active: string) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [pill, setPill] = useState({ x: 0, w: 0 });

  const measure = useCallback(() => {
    const root = containerRef.current;
    if (!root) return;
    const buttons = Array.from(root.querySelectorAll<HTMLElement>(':scope > button'));
    const index = buttons.findIndex((b) => b.classList.contains('active'));
    const target = buttons[index >= 0 ? index : 0];
    if (!target) return;
    // The pill is absolutely positioned at left:3px, so compensate for it.
    setPill({ x: target.offsetLeft - 3, w: target.offsetWidth });
  }, [active]);

  useLayoutEffect(() => {
    measure();
    const root = containerRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [measure]);

  const pillStyle = {
    '--pill-x': `${pill.x}px`,
    '--pill-w': `${pill.w}px`
  } as CSSProperties;

  return { containerRef, pillStyle };
}
