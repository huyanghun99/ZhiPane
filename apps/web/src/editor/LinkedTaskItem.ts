import TaskItem from '@tiptap/extension-task-item';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { Plugin } from '@tiptap/pm/state';
import { Fragment, Slice, type Node as PMModelNode } from '@tiptap/pm/model';
import type { PMNode } from './prosemirror';
import { LinkedTaskItemView } from './LinkedTaskItemView';
import {
  SOURCE_BLOCK_ID_ATTR,
  SOURCE_BLOCK_ID_HTML_ATTR,
  clearCopiedTaskAnchors,
  collectSourceBlockIds
} from './taskItemSource';

export { SOURCE_BLOCK_ID_ATTR, SOURCE_BLOCK_ID_HTML_ATTR };

type ElementLike = { getAttribute: (name: string) => string | null };

export function parseSourceBlockId(element: ElementLike): string | null {
  const raw = element.getAttribute(SOURCE_BLOCK_ID_HTML_ATTR);
  if (!raw) return null;
  const value = raw.trim();
  return value || null;
}

export function renderSourceBlockId(attributes: Record<string, unknown>): Record<string, string> {
  const raw = attributes[SOURCE_BLOCK_ID_ATTR];
  if (typeof raw !== 'string' || !raw.trim()) return {};
  return { [SOURCE_BLOCK_ID_HTML_ATTR]: raw.trim() };
}

/**
 * Original `taskItem` extended with an optional, stable source anchor.
 * The node name stays `taskItem`; nested items and `checked` are inherited.
 * Anchors are never generated on render, only when a conversion is requested.
 */
export const LinkedTaskItem = TaskItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      [SOURCE_BLOCK_ID_ATTR]: {
        default: null,
        keepOnSplit: false,
        parseHTML: (element: ElementLike) => parseSourceBlockId(element),
        renderHTML: (attributes: Record<string, unknown>) => renderSourceBlockId(attributes)
      }
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(LinkedTaskItemView);
  },

  addKeyboardShortcuts() {
    const parent = this.parent?.() ?? {};
    return {
      ...parent,
      Enter: () => {
        if (!this.editor.isActive(this.name)) return false;
        // A split creates the second item with a copy of the original attrs.
        // Clear the anchor on the freshly created item only (T14 §3).
        return this.editor
          .chain()
          .focus()
          .splitListItem(this.name)
          .updateAttributes(this.name, { [SOURCE_BLOCK_ID_ATTR]: null })
          .run();
      }
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          // Only paste (external or internal copy) goes through this hook;
          // drag-to-move uses ProseMirror's `dragging` slice and keeps anchors.
          handlePaste: (view, _event, slice) => {
            const nodes = Array.from(slice.content.content) as unknown as PMNode[];
            const hasAnchors = collectSourceBlockIds({ type: 'doc', content: nodes }).length > 0;
            if (!hasAnchors) return false;
            const cleaned = Fragment.fromArray(nodes.map((node) => clearCopiedTaskAnchors(node) as unknown as PMModelNode));
            view.dispatch(view.state.tr.replaceSelection(new Slice(cleaned, slice.openStart, slice.openEnd)).scrollIntoView());
            return true;
          }
        }
      })
    ];
  }
});

/** Type guard for the JSON shape produced by the extension. */
export function isTaskItem(node: PMNode | null | undefined): boolean {
  return node?.type === 'taskItem';
}
