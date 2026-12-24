import { useCallback, useRef, useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { EditorContent, useEditor, type Editor, ReactNodeViewRenderer } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { CodeBlock } from './CodeBlock';
import Placeholder from '@tiptap/extension-placeholder';
import TextStyle from '@tiptap/extension-text-style';
import Color from '@tiptap/extension-color';
import Highlight from '@tiptap/extension-highlight';
import Underline from '@tiptap/extension-underline';
import Link from '@tiptap/extension-link';
import Image from '@tiptap/extension-image';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import TableCell from '@tiptap/extension-table-cell';
import TaskList from '@tiptap/extension-task-list';
import { LinkedTaskItem } from './LinkedTaskItem';
import type { TaskSourceEditor } from './LinkedTaskItemView';
import type { PMNode } from './prosemirror';
import { emptyDoc, sanitizeProseMirrorDoc } from './prosemirror';
import { SlashCommand, type MediaKind } from './slash-command';
import { WikiLinkSuggestion } from './WikiLinkSuggestion';
import { EditorKeymap } from './editor-keymap';
import { AiPopover, type AiRequest } from './AiPopover';
import { AI_ACTIONS, type AiActionKind } from './ai-actions';
import type { AiTransformSource } from '@zhipane/shared';
import {
  cursorSource, minimalSnapshotDoc, plainTextContent, selectionSource,
  snapshotText, textToParagraphs
} from './ai-source';
import { Mermaid } from './Mermaid';
import { HtmlBlock } from './HtmlBlock';
import { Video, Audio, Pdf, FileCard } from './Media';
import { Callout } from './Callout';
import { Toggle } from './Toggle';
import { MathBlock, MathInline } from './Math';
import { Embed } from './Embed';
import { Drawio } from './Drawio';
import { Excalidraw } from './Excalidraw';
import { MarkdownShortcuts } from './MarkdownShortcuts';
import { BubbleMenu } from './BubbleMenu';
import { EditorToolbar } from './EditorToolbar';
import { TableHandles } from './TableHandles';
import { ImageView } from './ImageView';
import { BlockHandle } from './BlockHandle';
import { useUploads, inferKind } from './useUploads';
import { UploadOverlay } from './UploadOverlay';
import { classifyUrl, isSingleUrl, normalizeHref } from './url';
import { useToast } from '../components/Toast';
import { useDialog } from '../components/Dialog';
import { createTaskFromPage } from '../features/tasks/api';
import { urls } from '../nav';
import type { PageDetail } from '../types';

type RichEditorProps = {
  /** Seed used only to initialise / remount the editor. Never an AI baseline. */
  content: PMNode;
  /** Trusted, server-confirmed body. Only this advances the AI save baseline. */
  savedContent?: PMNode;
  editable?: boolean;
  workspaceId?: string;
  spaceId?: string;
  pageId?: string | null;
  onChange?: (payload: { contentJson: PMNode }) => void;
  onSave?: () => void;
  /** Wait until the saved note body contains the given source anchor. */
  onEnsureSaved?: (sourceBlockId: string) => Promise<PageDetail>;
  /** Saved content version used for page-scoped full-text operations. */
  contentVersion?: number;
  /** Unsaved edits force a temporary snapshot for full-text operations. */
  dirty?: boolean;
  title?: string;
};

function insertPlainText(ed: Editor, at: number, text: string) {
  const nodes = textToParagraphs(text);
  if (nodes.length) ed.chain().focus().insertContentAt(Math.min(at, ed.state.doc.content.size), nodes).run();
}

function replaceWithPlainText(ed: Editor, from: number, to: number, text: string) {
  const nodes = plainTextContent(text);
  if (nodes.length) ed.chain().focus().insertContentAt({ from, to }, nodes).run();
}

export function RichEditor({ content, savedContent, editable = true, workspaceId, spaceId, pageId, onChange, onSave, onEnsureSaved, contentVersion, dirty, title }: RichEditorProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const [pendingKind, setPendingKind] = useState<MediaKind>('image');
  const [aiReq, setAiReq] = useState<AiRequest | null>(null);
  const toast = useToast();
  const dialog = useDialog();
  const navigate = useNavigate();
  const qc = useQueryClient();

  // Distinguishes edits we emitted (local) from external `content` changes so
  // the sync effect never clobbers in-progress typing (replaces the old
  // full-document JSON.stringify comparison).
  const lastJsonRef = useRef<string>('');
  // O(1) apply guard: bumped only when the document actually changes, instead
  // of serialising the whole document on every render / streamed token.
  const docRevRef = useRef(0);
  // Last document received from the server (the saved baseline used to decide
  // whether /总结 can use the page source instead of an unsaved snapshot).
  const savedJsonRef = useRef<string>('');
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onEnsureSavedRef = useRef(onEnsureSaved);
  onEnsureSavedRef.current = onEnsureSaved;
  const taskContextRef = useRef({ workspaceId, spaceId, pageId });
  taskContextRef.current = { workspaceId, spaceId, pageId };
  const pageStateRef = useRef({ contentVersion, dirty, title });
  pageStateRef.current = { contentVersion, dirty, title };

  // Create a task from the selected text, mirroring the note right panel's
  // "添加任务" (same createTaskFromPage endpoint and page link), plus a toast
  // action that jumps straight to the new task in the task workbench.
  const createTaskMut = useMutation({
    mutationFn: (title: string) => createTaskFromPage(
      taskContextRef.current.workspaceId!, taskContextRef.current.pageId!, { title }
    ),
    onSuccess: ({ task }) => {
      const wsId = taskContextRef.current.workspaceId;
      const pId = taskContextRef.current.pageId;
      void Promise.all([
        qc.invalidateQueries({ queryKey: ['page-tasks', wsId, pId] }),
        qc.invalidateQueries({ queryKey: ['tasks-all', wsId] }),
        qc.invalidateQueries({ queryKey: ['task-calendar', wsId] }),
        qc.invalidateQueries({ queryKey: ['task-review-stats', wsId] })
      ]);
      toast.success('已添加为任务', {
        action: { label: '查看任务', onClick: () => navigate(`${urls.tasks()}?taskId=${task.id}`) },
        duration: 8000
      });
    },
    onError: (e: Error) => toast.error(`创建任务失败：${e.message}`)
  });

  // Open the streaming AI popover for a selection or block. A result can only
  // be applied while the editor document and page identity are unchanged.
  const openAi = useCallback((kind: AiActionKind, source: AiTransformSource, anchor: { top: number; left: number }, range: { from: number; to: number } | null) => {
    const ed = editorRef.current;
    if (!ed) return;
    const insertAt = range ? range.to : ed.state.selection.to;
    const docRev = docRevRef.current;
    const capturedPageId = taskContextRef.current.pageId;
    const canApply = () => {
      const current = editorRef.current;
      return !!current
        && docRevRef.current === docRev
        && taskContextRef.current.pageId === capturedPageId;
    };
    setAiReq({
      kind,
      source,
      anchor,
      canApply,
      onReplace: range && AI_ACTIONS[kind].canReplace
        ? (t) => replaceWithPlainText(ed, range.from, range.to, t)
        : undefined,
      onInsert: (t) => insertPlainText(ed, insertAt, t)
    });
  }, []);

  const makeApplyGuard = useCallback((pageIdAtRequest?: string | null) => {
    const docRev = docRevRef.current;
    return () => {
      const current = editorRef.current;
      return !!current
        && docRevRef.current === docRev
        && taskContextRef.current.pageId === pageIdAtRequest;
    };
  }, []);

  const uploads = useUploads({
    getEditor: () => editorRef.current,
    workspaceId,
    spaceId,
    pageId: pageId ?? undefined,
    onError: (m) => toast.error(m)
  });
  const uploadsRef = useRef(uploads);
  uploadsRef.current = uploads;

  const openFilePicker = (kind: MediaKind) => {
    setPendingKind(kind);
    if (fileRef.current) {
      fileRef.current.accept =
        kind === 'image' ? 'image/*'
          : kind === 'video' ? 'video/*'
          : kind === 'audio' ? 'audio/*'
          : kind === 'pdf' ? 'application/pdf'
          : '*';
      fileRef.current.value = '';
      fileRef.current.click();
    }
  };

  const insertByUrl = (kind: ReturnType<typeof classifyUrl>, url: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    if (kind === 'image') {
      ed.chain().focus().setImage({ src: url, alt: '' }).run();
    } else if (kind === 'video') {
      ed.chain().focus().insertContent({ type: 'video', attrs: { src: url, fileName: url, mimeType: '', size: null } }).run();
    } else if (kind === 'audio') {
      ed.chain().focus().insertContent({ type: 'audio', attrs: { src: url, fileName: url, mimeType: '', size: null } }).run();
    } else if (kind === 'embed') {
      ed.chain().focus().insertContent({ type: 'embed', attrs: { url } }).run();
    } else {
      ed.chain().focus().insertContent([
        { type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] }
      ]).run();
    }
  };

  const editor = useEditor({
    editable,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2, 3] }, codeBlock: false }),
      CodeBlock,
      Placeholder.configure({
        placeholder: '输入 “/” 唤起命令菜单，可插入标题、表格、流程图、图片等；支持 Markdown 快捷输入（#、>、-、1.、```）'
      }),
      TextStyle,
      Color,
      Highlight.configure({ multicolor: true }),
      Underline,
      Link.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        defaultProtocol: 'https',
        HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' },
        isAllowedUri: (uri) => normalizeHref(uri) !== null
      }),
      Image.extend({
      addAttributes() {
        return {
          ...this.parent?.(),
          width: { default: null, parseHTML: (el) => { const w = el.getAttribute('width') || el.style.width; return w ? parseInt(String(w).replace('px', '')) || null : null; }, renderHTML: (attrs) => attrs.width ? { width: attrs.width, style: `width: ${attrs.width}px` } : {} },
          align: { default: 'left', parseHTML: (el) => { const p = el.parentElement?.style.textAlign; return p === 'center' ? 'center' : p === 'right' ? 'right' : 'left'; }, renderHTML: () => ({}) }
        };
      },
      addNodeView() {
        return ReactNodeViewRenderer(ImageView);
      }
    }).configure({ inline: false, allowBase64: false }),
      TaskList,
      LinkedTaskItem.configure({ nested: true }),
      Table.configure({ resizable: true }),
      TableRow,
      TableHeader,
      TableCell,
      Mermaid,
      Video,
      Audio,
      Pdf,
      FileCard,
      Callout,
      Toggle,
      MathBlock,
      MathInline,
      Embed,
      Drawio,
      Excalidraw,
      HtmlBlock,
      WikiLinkSuggestion.configure({ getSpaceId: () => spaceId }),
      SlashCommand.configure({
        onPickFile: (kind) => openFilePicker(kind),
        onPickWikiLink: (range) => {
          void dialog.prompt({
            title: '插入页面链接',
            message: '输入目标页面标题，正文会生成 [[标题]] 引用并被反向链接面板识别。',
            placeholder: '页面标题',
            confirmText: '插入'
          }).then((title) => {
            const text = title?.trim();
            if (!text || !editorRef.current) return;
            editorRef.current.chain().focus().deleteRange(range).insertContent(`[[${text}]]`).run();
          });
        },
        onAiAction: (kind, range) => {
          const ed = editorRef.current;
          if (!ed) return;
          let rect: { top: number; left: number } = { top: window.innerHeight / 2, left: window.innerWidth / 2 };
          try { const c = ed.view.coordsAtPos(range.from); rect = { top: c.bottom, left: c.left }; } catch { /* fall back to center */ }

          if (kind === 'continue') {
            // Read the cursor window BEFORE deleting the slash command; the
            // helper also strips the trailing slash token from the input.
            const source = cursorSource(ed, range.from);
            ed.chain().focus().deleteRange(range).run();
            const insertAt = ed.state.selection.to;
            const guard = makeApplyGuard(taskContextRef.current.pageId);
            setAiReq({
              kind,
              source,
              anchor: rect,
              canApply: guard,
              onInsert: (t) => insertPlainText(ed, insertAt, t)
            });
            return;
          }

          // Slash "AI 总结" is the existing full-page entry. The slash command
          // itself must not be part of the document snapshot.
          ed.chain().focus().deleteRange(range).run();
          const guard = makeApplyGuard(taskContextRef.current.pageId);
          const doc = minimalSnapshotDoc(ed.getJSON() as PMNode);
          const state = pageStateRef.current;
          // Typing the slash command itself marks the page dirty upstream. The
          // command text has now been removed, so compare against the last
          // server baseline instead of trusting that transient dirty flag.
          const hasUnsavedChanges = JSON.stringify(ed.getJSON()) !== savedJsonRef.current;
          const source: AiTransformSource = (!hasUnsavedChanges && pageId && state.contentVersion)
            ? { type: 'page', pageId, contentVersion: state.contentVersion }
            : { type: 'snapshot', snapshotId: '' };
          setAiReq({
            kind,
            source,
            anchor: rect,
            canApply: guard,
            snapshotPayload: { title: state.title ?? '', contentJson: doc, textContent: snapshotText(doc) },
            onInsert: (t) => insertPlainText(ed, ed.state.selection.to, t)
          });
        }
      }),
      MarkdownShortcuts,
      EditorKeymap.configure({
        onSave: () => onSaveRef.current?.(),
        onLink: () => (editorRef.current?.view.dom as HTMLElement | undefined)?.dispatchEvent(new CustomEvent('zhipane:edit-link'))
      })
    ],
    content: content ?? emptyDoc,
    editorProps: {
      attributes: { class: 'prosemirror-host' },
      handlePaste: (_view, event) => {
        const cdata = (event as ClipboardEvent).clipboardData;
        const files = Array.from(cdata?.files ?? []);
        if (files.length) {
          files.forEach((f) => uploadsRef.current.start(f));
          return true;
        }
        const text = (cdata?.getData('text/plain') ?? '').trim();
        if (isSingleUrl(text)) {
          insertByUrl(classifyUrl(text), text);
          return true;
        }
        return false;
      },
      handleDrop: (_view, event) => {
        const files = Array.from(((event as DragEvent).dataTransfer?.files ?? []));
        if (files.length === 0) return false;
        event.preventDefault();
        files.forEach((f) => uploadsRef.current.start(f, inferKind(f)));
        return true;
      }
    },
    onCreate: ({ editor: ed }) => {
      lastJsonRef.current = JSON.stringify(ed.getJSON());
    },
    onUpdate: ({ editor: ed }) => {
      docRevRef.current += 1;
      const json = ed.getJSON() as PMNode;
      lastJsonRef.current = JSON.stringify(json);
      onChange?.({ contentJson: json });
    }
  });

  editorRef.current = editor;
  if (editor) {
    // Node views read this from the editor instance instead of a module-level
    // "last opened page". The refs keep context/callback fresh across renders.
    const sourceEditor = editor as TaskSourceEditor;
    sourceEditor.taskSourceContext = taskContextRef.current;
    sourceEditor.taskSourceEnsureSaved = (id) => onEnsureSavedRef.current?.(id) ?? Promise.reject(new Error('保存回调尚未就绪'));
  }

  // Internal [[page]] links are rendered as ordinary anchors; route them in-app
  // instead of letting the browser navigate/reload.
  useEffect(() => {
    const root = editor?.view.dom;
    if (!root) return;
    const onClick = (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement | null)?.closest('a[href^="/p/"]') as HTMLAnchorElement | null;
      const href = anchor?.getAttribute('href');
      if (!href) return;
      e.preventDefault();
      navigate(href);
    };
    root.addEventListener('click', onClick);
    return () => root.removeEventListener('click', onClick);
  }, [editor, navigate]);

  // Only a server-confirmed body may advance the AI baseline. The editor seed
  // (draft recovery, conflict resolution, page switch) must never be treated
  // as "already saved" just because it was loaded into the editor.
  useEffect(() => {
    savedJsonRef.current = JSON.stringify(sanitizeProseMirrorDoc((savedContent ?? emptyDoc) as PMNode));
  }, [savedContent]);

  // Sync when the external `content` prop changes (page switch, fresh server
  // data, draft/conflict resolution). We compare against the JSON we last
  // emitted (lastJsonRef): if the incoming content equals our own edit echoed
  // back, we skip; otherwise it is a genuine external update and we apply it
  // while restoring the cursor position where possible.
  useEffect(() => {
    if (!editor) return;
    const target = sanitizeProseMirrorDoc((content ?? emptyDoc) as PMNode);
    const targetStr = JSON.stringify(target);
    if (targetStr === lastJsonRef.current) return;
    const { from, to } = editor.state.selection;
    try {
      editor.commands.setContent(target, false);
    } catch (err) {
      console.error('[RichEditor] failed to load page content', err);
    }
    docRevRef.current += 1;
    lastJsonRef.current = targetStr;
    const size = editor.state.doc.content.size;
    try {
      editor.commands.setTextSelection({ from: Math.min(from, size), to: Math.min(to, size) });
    } catch {
      /* selection out of range after external replace — leave default */
    }
  }, [content, editor]);

  if (!editor) return <div className="editor-loading">编辑器加载中…</div>;

  return (
    <div className="rich-editor">
      <EditorToolbar editor={editor} />
      <EditorContent editor={editor} className="editor-content" />

      <BubbleMenu
        editor={editor}
        onAi={workspaceId && spaceId ? (kind, text, anchor) => {
          const { from, to } = editor.state.selection;
          openAi(kind, selectionSource(editor, text, from, to), anchor, { from, to });
        } : undefined}
        onAddTask={workspaceId && pageId ? (text) => createTaskMut.mutate(text) : undefined}
      />
      <BlockHandle editor={editor} />
      <TableHandles editor={editor} />

      {aiReq && workspaceId && spaceId && (
        <AiPopover
          request={aiReq}
          workspaceId={workspaceId}
          spaceId={spaceId}
          pageId={pageId ?? undefined}
          onClose={() => setAiReq(null)}
        />
      )}

      <UploadOverlay
        items={uploads.items}
        onCancel={uploads.cancel}
        onRetry={uploads.retry}
        onDismiss={uploads.cancel}
      />

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const f = e.target.files && e.target.files[0];
          if (f) uploadsRef.current.start(f, pendingKind);
          e.target.value = '';
        }}
      />
    </div>
  );
}
