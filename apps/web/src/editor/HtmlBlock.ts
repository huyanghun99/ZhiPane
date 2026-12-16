import { ReactNodeViewRenderer } from '@tiptap/react';
import { createZhipaneBlock } from './blockContract';
import { HtmlBlockView } from './HtmlBlockView';
import { clampHtmlBlockHeight } from './htmlText';

export interface HtmlBlockAttrs {
  html: string;
  title: string;
  height: number;
  filename?: string;
}

export { HTML_BLOCK_MAX_BYTES, clampHtmlBlockHeight } from './htmlText';

const HtmlBlockBase = createZhipaneBlock({
  name: 'htmlBlock',
  dataType: 'html-block',
  atom: true,
  addAttributes: () => ({
    html: {
      default: '',
      parseHTML: (el: HTMLElement) => el.getAttribute('data-html') ?? '',
      renderHTML: (attrs: Record<string, unknown>) => attrs.html ? { 'data-html': String(attrs.html) } : {}
    },
    title: {
      default: '',
      parseHTML: (el: HTMLElement) => el.getAttribute('data-title') ?? '',
      renderHTML: (attrs: Record<string, unknown>) => attrs.title ? { 'data-title': String(attrs.title) } : {}
    },
    height: {
      default: 480,
      parseHTML: (el: HTMLElement) => clampHtmlBlockHeight(el.getAttribute('data-height')),
      renderHTML: (attrs: Record<string, unknown>) => ({ 'data-height': String(clampHtmlBlockHeight(attrs.height)) })
    },
    filename: {
      default: null,
      parseHTML: (el: HTMLElement) => el.getAttribute('data-filename') || null,
      renderHTML: (attrs: Record<string, unknown>) => attrs.filename ? { 'data-filename': String(attrs.filename) } : {}
    }
  }),
  addNodeView: () => ReactNodeViewRenderer(HtmlBlockView)
});

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    htmlBlock: {
      /** Insert a sandboxed single-file HTML preview block. */
      insertHtmlBlock: (attrs?: Partial<HtmlBlockAttrs>) => ReturnType;
    };
  }
}

export const HtmlBlock = HtmlBlockBase.extend({
  addCommands() {
    return {
      insertHtmlBlock: (attrs: Partial<HtmlBlockAttrs> = {}) => ({ commands }) => commands.insertContent({
        type: this.name,
        attrs: {
          html: attrs.html ?? '',
          title: attrs.title ?? '',
          height: clampHtmlBlockHeight(attrs.height ?? 480),
          filename: attrs.filename ?? null
        }
      })
    };
  }
});
