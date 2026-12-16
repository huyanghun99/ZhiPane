import React, { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import { Extension, ReactRenderer, type Editor, type Range } from '@tiptap/react';
import { PluginKey } from '@tiptap/pm/state';
import Suggestion, { type SuggestionProps } from '@tiptap/suggestion';
import { api } from '../api';

// Must be unique: the slash command also mounts a @tiptap/suggestion plugin.
const wikiLinkSuggestionKey = new PluginKey('wikiLinkSuggestion');

export interface WikiLinkItem { id: string; title: string }
interface WikiMenuRef { onKeyDown: (event: KeyboardEvent) => boolean }

/** Minimal suggestion menu; mirrors SlashMenu without introducing a .tsx file. */
const WikiMenu = forwardRef<WikiMenuRef, { items: WikiLinkItem[]; command: (item: WikiLinkItem) => void }>(
  ({ items, command }, ref) => {
    const [selected, setSelected] = useState(0);
    useEffect(() => setSelected(0), [items]);
    useImperativeHandle(ref, () => ({
      onKeyDown(event: KeyboardEvent) {
        if (items.length === 0) return false;
        if (event.key === 'ArrowUp') { setSelected((s) => (s + items.length - 1) % items.length); return true; }
        if (event.key === 'ArrowDown') { setSelected((s) => (s + 1) % items.length); return true; }
        if (event.key === 'Enter') { if (items[selected]) command(items[selected]); return true; }
        return false;
      }
    }));

    if (items.length === 0) {
      return React.createElement('div', { className: 'slash-menu' },
        React.createElement('div', { className: 'slash-empty' }, '无匹配页面'));
    }
    return React.createElement('div', { className: 'slash-menu' }, items.map((item, i) =>
      React.createElement('button', {
        type: 'button',
        key: item.id,
        className: `slash-item${i === selected ? ' active' : ''}`,
        onMouseEnter: () => setSelected(i),
        onMouseDown: (e: React.MouseEvent) => { e.preventDefault(); command(item); }
      },
        React.createElement('span', { className: 'slash-icon' }, '🔗'),
        React.createElement('span', { className: 'slash-text' },
          React.createElement('b', null, item.title),
          React.createElement('small', null, '插入 [[页面标题]] 双向链接')
        )
      )
    ));
  }
);
WikiMenu.displayName = 'WikiMenu';

export interface WikiLinkSuggestionOptions {
  suggestion?: Record<string, unknown>;
  getSpaceId: () => string | undefined;
}

/**
 * `[[` trigger backed by @tiptap/suggestion. The inserted text stays plain
 * `[[标题]]` (so extractText / backlink LIKE queries still work) while carrying
 * an internal Link mark whose href lets the editor navigate in-app.
 */
export const WikiLinkSuggestion = Extension.create<WikiLinkSuggestionOptions>({
  name: 'wikiLinkSuggestion',

  addOptions() {
    return { suggestion: {}, getSpaceId: () => undefined };
  },

  addProseMirrorPlugins() {
    const getSpaceId = this.options.getSpaceId;
    return [
      Suggestion<WikiLinkItem>({
        editor: this.editor,
        pluginKey: wikiLinkSuggestionKey,
        char: '[[',
        startOfLine: false,
        items: async ({ query }: { query: string }) => {
          const spaceId = getSpaceId();
          if (!spaceId) return [];
          try {
            const { pages } = await api<{ pages: { id: string; title: string }[] }>(`/api/pages?spaceId=${spaceId}`);
            const q = query.trim().toLowerCase();
            return pages
              .filter((p) => !q || p.title.toLowerCase().includes(q))
              .slice(0, 12)
              .map((p) => ({ id: p.id, title: p.title }));
          } catch {
            return [];
          }
        },
        command: ({ editor, range, props }: { editor: Editor; range: Range; props: WikiLinkItem }) => {
          editor.chain().focus().deleteRange(range).insertContent({
            type: 'text',
            text: `[[${props.title}]]`,
            marks: [{ type: 'link', attrs: { href: `/p/${props.id}` } }]
          }).run();
        },
        render: () => {
          let component: ReactRenderer<WikiMenuRef> | null = null;
          let popup: HTMLDivElement | null = null;
          const place = (rect: DOMRect | null | undefined) => {
            if (!popup || !rect) return;
            popup.style.top = `${Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - popup.offsetHeight - 12))}px`;
            popup.style.left = `${Math.min(rect.left, window.innerWidth - popup.offsetWidth - 12)}px`;
          };
          return {
            onStart: (props: SuggestionProps<WikiLinkItem>) => {
              component = new ReactRenderer(WikiMenu, {
                props: { items: props.items as WikiLinkItem[], command: (item: WikiLinkItem) => props.command(item) },
                editor: props.editor
              });
              popup = document.createElement('div');
              popup.className = 'slash-popup';
              document.body.appendChild(popup);
              popup.appendChild(component.element);
              place(props.clientRect?.());
            },
            onUpdate: (props: SuggestionProps<WikiLinkItem>) => {
              component?.updateProps({ items: props.items as WikiLinkItem[], command: (item: WikiLinkItem) => props.command(item) });
              place(props.clientRect?.());
            },
            onKeyDown: (props: { event: KeyboardEvent }) => {
              if (props.event.key === 'Escape') { popup?.remove(); popup = null; return true; }
              return component?.ref?.onKeyDown(props.event) ?? false;
            },
            onExit: () => {
              popup?.remove(); popup = null;
              component?.destroy(); component = null;
            }
          };
        }
      })
    ];
  }
});
