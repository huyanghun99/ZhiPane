import { ReactNodeViewRenderer } from '@tiptap/react';
import { MermaidView } from './MermaidView';
import { createZhipaneBlock } from './blockContract';

export const Mermaid = createZhipaneBlock({
  name: 'mermaid',
  dataType: 'mermaid',
  addAttributes: () => ({
    code: {
      default: 'graph TD\n  A[开始] --> B[结束]',
      parseHTML: (el: HTMLElement) => el.getAttribute('data-code') ?? el.textContent ?? '',
      renderHTML: (attrs: Record<string, unknown>) => ({ 'data-code': attrs.code })
    },
    width: {
      default: null,
      parseHTML: (el: HTMLElement) => {
        const n = Number(el.getAttribute('data-width'));
        return Number.isFinite(n) && n > 0 ? n : null;
      },
      renderHTML: (attrs: Record<string, unknown>) => attrs.width ? { 'data-width': String(attrs.width) } : {}
    },
    zoom: {
      default: 1,
      parseHTML: (el: HTMLElement) => Number(el.getAttribute('data-zoom')) || 1,
      renderHTML: (attrs: Record<string, unknown>) => ({ 'data-zoom': String(attrs.zoom ?? 1) })
    }
  }),
  addNodeView: () => ReactNodeViewRenderer(MermaidView)
});
