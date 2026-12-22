import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RotateCw } from 'lucide-react';
import { api, post, archivePage, ApiError } from '../../api';
import { ImportModal } from '../../ImportModal';
import { ShareModal } from '../../ShareModal';
import { RichEditor } from '../../editor/RichEditor';
import { emptyDoc, extractText, type PMNode } from '../../editor/prosemirror';
import { EditorSkeleton } from '../../components/Skeleton';
import { ErrorState } from '../../components/ErrorState';
import { useToast } from '../../components/Toast';
import { useDialog } from '../../components/Dialog';
import { useFavorites } from '../../hooks/useFavorites';
import { useEditorStatus, type SaveState } from '../shell/editorStatus';
import { useDeletePage } from './useDeletePage';
import {
  loadDraft, saveDraft, clearDraft, draftEquals, migrateLegacyDraft,
  type LocalDraft, type DraftScope
} from '../../editor/draft';
import {
  consumeBlockScroll, consumePendingScroll, parseBlockTarget, scrollEditorToBlock, scrollEditorToText
} from '../../editor/scrollTo';
import { ConflictModal } from './ConflictModal';
import { RevisionModal } from './RevisionModal';
import { SaveBarrier, ensureSaved as ensureSavedPage } from './saveBarrier';
import { pageSaveCoordinator, type SaveResult } from './saveCoordinator';
import type { PageDetail, Space, TreeNode, Workspace } from '../../types';

function newSessionId(): string {
  try { return crypto.randomUUID(); } catch { return `session-${Math.random().toString(36).slice(2)}`; }
}

/**
 * Center-column document editor.
 *
 * All save paths go through the page-scoped `pageSaveCoordinator`: the editor
 * only owns display state. Draft recovery uses one explicit document-replace
 * function that updates title/doc state AND the buffer refs together, so no
 * Tiptap onCreate/onUpdate callback is needed to bring them into agreement.
 */
export function PageEditor({ workspace, space, pageId, userId, onSelectPage }: {
  workspace: Workspace;
  space: Space;
  pageId: string;
  userId: string;
  onSelectPage: (id: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const location = useLocation();
  const dialog = useDialog();
  const { setStatus } = useEditorStatus();
  const { isFavorite, toggle: toggleFavorite } = useFavorites();

  const sessionIdRef = useRef(newSessionId());
  const sessionId = sessionIdRef.current;

  const { data, isLoading, isError, error, refetch } = useQuery<{ page: PageDetail }>({
    queryKey: ['page-detail', pageId],
    staleTime: 0,
    refetchOnWindowFocus: false,
    queryFn: () => api(`/api/pages/${pageId}`)
  });
  const page = data?.page ?? null;

  const [title, setTitle] = useState('');
  const [seed, setSeed] = useState<PMNode>(emptyDoc);
  const [trustedDoc, setTrustedDoc] = useState<PMNode>(emptyDoc);
  const [ek, setEk] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showShare, setShowShare] = useState(false);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<LocalDraft | null>(null);
  const [conflict, setConflict] = useState<{
    serverVersion: number; serverTitle?: string; serverText?: string; serverDoc: PMNode;
  } | null>(null);

  const titleRef = useRef(title);
  const docRef = useRef<PMNode>(emptyDoc);
  const pageRef = useRef(page); pageRef.current = page;

  const scope: DraftScope = useMemo(
    () => ({ userId, workspaceId: workspace.id, pageId }),
    [userId, workspace.id, pageId]
  );

  // Re-render on coordinator status changes without coupling effects to the
  // mutation object (which changes identity on every keystroke).
  const statusKey = useSyncExternalStore(
    pageSaveCoordinator.subscribe,
    () => pageSaveCoordinator.statusKey(pageId),
    () => 'idle|false|0|'
  );
  const status = useMemo(
    () => pageSaveCoordinator.getStatus(pageId),
    [statusKey, pageId]
  );

  /** The single place that replaces the displayed document and its buffers. */
  const applyDocument = useCallback((nextTitle: string, nextDoc: PMNode, remount: boolean) => {
    titleRef.current = nextTitle;
    docRef.current = nextDoc;
    setTitle(nextTitle);
    setSeed(nextDoc);
    setDirty(false);
    if (remount) setEk((k) => k + 1);
  }, []);

  const syncFromServer = useCallback((p: PageDetail, remount: boolean) => {
    const content = (p.contentJson && Object.keys(p.contentJson as object).length
      ? p.contentJson : emptyDoc) as PMNode;
    applyDocument(p.title ?? '', content, remount);
    setTrustedDoc(content);
    pageSaveCoordinator.setBaseline(p.id, sessionId, { ...p, contentJson: content });
  }, [applyDocument, sessionId]);

  // Load / switch page. The server response is the authority on access: only
  // after it arrives do we even look at a legacy page-keyed draft.
  useEffect(() => {
    if (!page) return;
    const serverDoc = (page.contentJson && Object.keys(page.contentJson as object).length
      ? page.contentJson : emptyDoc) as PMNode;
    const serverTitle = page.title ?? '';
    pageSaveCoordinator.register({
      pageId, sessionId, scope, title: serverTitle, doc: serverDoc,
      contentVersion: page.contentVersion
    });
    applyDocument(serverTitle, serverDoc, true);
    setTrustedDoc(serverDoc);

    // A→B→A within one session: the coordinator still owns the unsaved buffer.
    const buffered = pageSaveCoordinator.getPendingBuffer(pageId);
    if (buffered) {
      titleRef.current = buffered.title;
      docRef.current = buffered.doc;
      setTitle(buffered.title);
      setSeed(buffered.doc);
      setDirty(pageSaveCoordinator.getStatus(pageId).dirty);
      setPendingDraft(null);
      return;
    }

    migrateLegacyDraft(scope);
    const loaded = loadDraft(scope);
    const draft = loaded?.draft ?? null;
    if (draft && !draftEquals(draft, serverTitle, page.contentJson)) {
      setPendingDraft(draft);
    } else {
      setPendingDraft(null);
      if (loaded?.source === 'scoped') {
        saveDraft(scope, { title: serverTitle, doc: serverDoc, savedAt: Date.now() });
      }
    }
  }, [page?.id]);

  // Any successful save (autosave included) advances the trusted version and
  // query cache. The display buffer is NOT replaced unless it matches.
  useEffect(() => pageSaveCoordinator.onSaved((res: SaveResult) => {
    if (res.pageId !== pageId || res.sessionId !== sessionId) return;
    const saved = res.page;
    setTrustedDoc((saved.contentJson ?? emptyDoc) as PMNode);
    patchTreeNode(saved);
    qc.setQueryData<{ page: PageDetail }>(['page-detail', pageId], (old) =>
      old ? { page: { ...old.page, ...saved } } : old
    );
  }), [pageId, sessionId, qc]);

  const patchTreeNode = useCallback((p: PageDetail) => {
    qc.setQueryData<{ tree: TreeNode[] }>(['page-tree', space.id], (old) => {
      if (!old) return old;
      const walk = (nodes: TreeNode[]): TreeNode[] =>
        nodes.map((n) =>
          n.id === p.id
            ? { ...n, title: p.title, llmProcessStatus: p.llmProcessStatus }
            : { ...n, children: walk(n.children) }
        );
      return { tree: walk(old.tree) };
    });
    qc.setQueryData<{ page: PageDetail }>(['page-detail', p.id], (old) =>
      old ? { page: { ...old.page, title: p.title, contentJson: p.contentJson, contentVersion: p.contentVersion, llmProcessStatus: p.llmProcessStatus } } : old
    );
  }, [qc, space.id]);

  const showConflict = useCallback(async (serverVersion: number) => {
    let server: PageDetail | undefined;
    try {
      server = (await api<{ page: PageDetail }>(`/api/pages/${pageRef.current?.id}`)).page;
    } catch {
      server = undefined;
    }
    setConflict({
      serverVersion,
      serverTitle: server?.title,
      serverText: server?.textContent,
      serverDoc: (server?.contentJson && Object.keys(server.contentJson as object).length
        ? server.contentJson : emptyDoc) as PMNode
    });
  }, []);

  // Conflicts/error from background autosave surface here as well as from the
  // explicit save promise.
  const handledErrorRef = useRef<unknown>(null);
  useEffect(() => {
    if (status.error && status.error !== handledErrorRef.current) {
      handledErrorRef.current = status.error;
      const err = status.error as ApiError;
      const data = err?.data as { serverVersion?: number } | undefined;
      if (err?.status === 409 || (err?.message ?? '').includes('conflict') || (err?.message ?? '').includes('Version')) {
        pageSaveCoordinator.pauseAutosave(pageId, true);
        if (typeof data?.serverVersion === 'number') void showConflict(data.serverVersion);
        else void showConflict(status.version + 1);
      } else {
        toast.error(`保存失败：${err?.message ?? '未知错误'}`);
      }
    }
    if (!status.error) handledErrorRef.current = null;
  }, [status.error, status.version, pageId, showConflict, toast]);

  const saveNow = useCallback(() => {
    if (!pageRef.current) return Promise.reject(new Error('未选择页面'));
    return pageSaveCoordinator.save(pageId, sessionId, { autosave: false });
  }, [pageId, sessionId]);

  const barrierRef = useRef(new SaveBarrier());
  const ensureSaved = useCallback((anchor: string) => ensureSavedPage(barrierRef.current, {
    anchor,
    pending: () => pageSaveCoordinator.pending(pageId),
    savedSnapshot: () => pageSaveCoordinator.sentDoc(pageId),
    currentDoc: () => pageSaveCoordinator.currentDoc(pageId) ?? docRef.current,
    savedPageDoc: (res) => res.page.contentJson as PMNode,
    cleanPage: () => pageSaveCoordinator.cleanPage(pageId),
    save: () => pageSaveCoordinator.save(pageId, sessionId, { autosave: false })
  }), [pageId, sessionId]);

  // When a citation click requests a scroll to a specific chunk, jump to it
  // once the editor content is mounted. Retries briefly while the doc loads.
  const scrolledRef = useRef<number>(-1);
  useEffect(() => {
    const text = consumePendingScroll();
    if (!text || scrolledRef.current === ek) return;
    scrolledRef.current = ek;
    const tryScroll = (attempt: number) => {
      const root = document.querySelector('.editor-content') as HTMLElement | null;
      if (scrollEditorToText(root, text)) return;
      if (attempt < 5) window.setTimeout(() => tryScroll(attempt + 1), 300);
    };
    tryScroll(0);
  }, [ek]);

  // Task → note jumps carry a source anchor in the URL. Re-run on query changes
  // so a second jump to another anchor on the same page also lands correctly.
  const reportedBlockRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!page?.id) return;
    const fromUrl = parseBlockTarget(location.search, page.id);
    const blockId = fromUrl?.blockId ?? consumeBlockScroll(page.id);
    if (!blockId) return;
    const key = `${page.id}|${blockId}`;
    let attempts = 0;
    let timer: number | undefined;
    const tryScroll = () => {
      const root = document.querySelector('.editor-content') as HTMLElement | null;
      if (scrollEditorToBlock(root, blockId)) return;
      if (attempts < 6) {
        attempts += 1;
        timer = window.setTimeout(tryScroll, 250);
        return;
      }
      if (!reportedBlockRef.current.has(key)) {
        reportedBlockRef.current.add(key);
        toast.info('来源待办已移动或删除，已打开整篇笔记');
      }
    };
    tryScroll();
    return () => { if (timer) window.clearTimeout(timer); };
  }, [location.search, page?.id, ek, toast]);

  const exportPage = useCallback(async () => {
    if (!page) return;
    try {
      const res = await post<{ markdown: string; title: string }>(`/api/io/export/page/${page.id}`, {});
      const blob = new Blob([res.markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${res.title || 'note'}.md`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast.error(`导出失败：${(e as Error).message}`);
    }
  }, [page, toast]);

  const deletePage = useDeletePage(space, (id) => { if (id === pageId) onSelectPage(''); });
  const requestDelete = useCallback(async () => {
    if (!page) return;
    const ok = await dialog.confirm({
      title: '删除这篇笔记？',
      message: '删除后可在提示中撤销。',
      confirmText: '删除',
      danger: true
    });
    if (ok) deletePage({ id: page.id, title });
  }, [page, title, dialog, deletePage]);

  const requestArchive = useCallback(async () => {
    if (!page) return;
    const ok = await dialog.confirm({
      title: '归档这篇笔记？',
      message: '归档后会从目录树中隐藏，可在「归档中心 → 已归档笔记」恢复。',
      confirmText: '归档'
    });
    if (!ok) return;
    try {
      await archivePage(page.id);
      qc.invalidateQueries({ queryKey: ['page-tree', space.id] });
      qc.invalidateQueries({ queryKey: ['archived-pages'] });
      toast.success(`已归档「${page.title || '未命名笔记'}」`);
      onSelectPage('');
    } catch (err) {
      toast.error(`归档失败：${(err as Error).message}`);
    }
  }, [page, dialog, qc, space.id, toast, onSelectPage]);

  // ---- Draft recovery ----
  const recoverDraft = useCallback(() => {
    const d = pendingDraft;
    if (!d) return;
    const nextDoc = d.doc as PMNode;
    applyDocument(d.title, nextDoc, true);
    pageSaveCoordinator.updateBuffer(pageId, sessionId, { title: d.title, doc: nextDoc });
    setPendingDraft(null);
  }, [pendingDraft, applyDocument, pageId, sessionId]);

  const discardDraft = useCallback(() => {
    clearDraft(scope);
    setPendingDraft(null);
  }, [scope]);

  // ---- Conflict resolution ----
  const keepMine = useCallback(async () => {
    const c = conflict;
    if (!c) return;
    try {
      pageSaveCoordinator.adoptServerVersion(pageId, sessionId, c.serverVersion);
      const res = await pageSaveCoordinator.save(pageId, sessionId, { autosave: false });
      const p = res.page;
      applyDocument(p.title, (p.contentJson ?? emptyDoc) as PMNode, true);
      setTrustedDoc((p.contentJson ?? emptyDoc) as PMNode);
      patchTreeNode(p);
      toast.success('已用本地版本覆盖');
    } catch (e) {
      toast.error(`覆盖失败：${(e as Error).message}`);
    } finally {
      setConflict(null);
    }
  }, [conflict, pageId, sessionId, applyDocument, patchTreeNode, toast]);

  const useTheirs = useCallback(() => {
    const c = conflict;
    if (!c) return;
    syncFromServer(
      { ...(pageRef.current as PageDetail), title: c.serverTitle ?? '', contentJson: c.serverDoc, contentVersion: c.serverVersion } as PageDetail,
      true
    );
    setPendingDraft(null);
    setConflict(null);
  }, [conflict, syncFromServer]);

  const saveCopy = useCallback(async () => {
    try {
      const res = await post<{ page: PageDetail }>('/api/pages', {
        spaceId: space.id,
        title: `${titleRef.current || '未命名笔记'}（副本）`,
        contentJson: docRef.current,
        textContent: extractText(docRef.current)
      });
      clearDraft(scope);
      await qc.invalidateQueries({ queryKey: ['page-tree', space.id] });
      toast.success('已另存为副本');
      setConflict(null);
      onSelectPage(res.page.id);
    } catch (e) {
      toast.error(`另存失败：${(e as Error).message}`);
    }
  }, [space.id, scope, qc, toast, onSelectPage]);

  // Ctrl/Cmd+S → immediate save through the same coordinator.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveNow().catch(() => { /* surfaced via save status */ });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saveNow]);

  const saving = status.state === 'saving';
  const saveState: SaveState = conflict
    ? 'conflict'
    : status.state === 'error' || status.state === 'conflict' ? status.state
      : saving ? 'saving' : dirty ? 'dirty' : page ? 'saved' : 'idle';
  const contentVersion = page ? (status.version || page.contentVersion) : undefined;

  const actionsRef = useRef({
    onSave: () => {},
    onShare: () => {},
    onExport: () => {},
    onImport: () => {},
    onDelete: () => {},
    onArchive: () => {},
    onPrint: () => {},
    onRevisionHistory: () => {},
    onToggleFavorite: () => {}
  });
  const fav = page ? isFavorite(page.id) : false;
  actionsRef.current = {
    onSave: () => { void saveNow().catch(() => { /* surfaced via save status */ }); },
    onShare: () => setShowShare(true),
    onExport: () => { void exportPage(); },
    onImport: () => setShowImport(true),
    onDelete: () => { void requestDelete(); },
    onArchive: () => { void requestArchive(); },
    onPrint: () => window.print(),
    onRevisionHistory: () => setRevisionOpen(true),
    onToggleFavorite: () => {
      if (!page) return;
      const now = toggleFavorite(page.id);
      toast.success(now ? '已加入收藏' : '已取消收藏');
    }
  };

  useEffect(() => {
    setStatus({
      hasPage: !!page,
      saveState,
      pageTitle: title,
      pageId: page?.id,
      contentVersion,
      llmStatus: page?.llmProcessStatus,
      favorite: fav,
      onSave: () => actionsRef.current.onSave(),
      onShare: () => actionsRef.current.onShare(),
      onExport: () => actionsRef.current.onExport(),
      onImport: () => actionsRef.current.onImport(),
      onDelete: () => actionsRef.current.onDelete(),
      onArchive: () => actionsRef.current.onArchive(),
      onPrint: () => actionsRef.current.onPrint(),
      onRevisionHistory: () => actionsRef.current.onRevisionHistory(),
      onToggleFavorite: () => actionsRef.current.onToggleFavorite()
    });
  }, [page?.id, contentVersion, page?.llmProcessStatus, title, saveState, fav, setStatus]);

  // Unmount only clears the toolbar. Queued work stays with the coordinator.
  useEffect(() => () => setStatus({ hasPage: false, saveState: 'idle' }), [setStatus]);

  if (isLoading && !page) return <EditorSkeleton />;
  if (isError) return <ErrorState message={(error as Error)?.message} onRetry={() => refetch()} />;
  if (!page) return null;

  return (
    <div className="page-editor">
      {pendingDraft && (
        <div className="draft-banner">
          <span className="draft-info">
            <RotateCw size={14} />
            检测到未保存的本地草稿（{new Date(pendingDraft.savedAt).toLocaleString()}），是否恢复？
          </span>
          <div className="draft-actions">
            <button className="primary sm" onClick={recoverDraft}>恢复草稿</button>
            <button className="ghost sm" onClick={discardDraft}>丢弃</button>
          </div>
        </div>
      )}

      <div className="page-title-row">
        <input
          className="title-input"
          value={title}
          placeholder="无标题笔记"
          onChange={(e) => {
            const next = e.target.value;
            titleRef.current = next;
            pageSaveCoordinator.updateBuffer(pageId, sessionId, { title: next });
            setTitle(next);
            setDirty(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              const pm = document.querySelector('.editor-content .ProseMirror') as HTMLElement | null;
              pm?.focus();
            }
          }}
        />
      </div>
      <RichEditor
        key={`${page.id}:${ek}`}
        content={seed}
        savedContent={trustedDoc}
        workspaceId={workspace.id}
        spaceId={space.id}
        pageId={page.id}
        onChange={({ contentJson }) => {
          docRef.current = contentJson;
          pageSaveCoordinator.updateBuffer(pageId, sessionId, { doc: contentJson });
          setDirty(true);
        }}
        onSave={() => { void saveNow().catch(() => { /* surfaced via save status */ }); }}
        onEnsureSaved={(sourceBlockId) => ensureSaved(sourceBlockId).then((res) => res.page)}
        contentVersion={contentVersion}
        dirty={dirty}
        title={title}
      />

      {conflict && (
        <ConflictModal
          serverVersion={conflict.serverVersion}
          myTitle={title}
          myText={extractText(docRef.current)}
          serverTitle={conflict.serverTitle}
          serverText={conflict.serverText}
          onKeepMine={() => { void keepMine(); }}
          onUseTheirs={useTheirs}
          onSaveCopy={() => { void saveCopy(); }}
          onCancel={() => {
            pageSaveCoordinator.pauseAutosave(pageId, true);
            setConflict(null);
          }}
        />
      )}

      {revisionOpen && (
        <RevisionModal
          pageId={page.id}
          expectedContentVersion={contentVersion ?? page.contentVersion}
          onClose={() => setRevisionOpen(false)}
          onRestored={(restored) => {
            syncFromServer(restored, true);
            patchTreeNode(restored);
            void qc.invalidateQueries({ queryKey: ['page-revisions', restored.id] });
            toast.success('已恢复到所选版本');
          }}
        />
      )}

      {showImport && (
        <ImportModal workspaceId={workspace.id} spaceId={space.id} spaceName={space.name}
          onClose={() => setShowImport(false)} onImported={(id) => onSelectPage(id)} />
      )}
      {showShare && (
        <ShareModal workspaceId={workspace.id} targetType="page" targetId={page.id} targetTitle={title}
          onClose={() => setShowShare(false)} />
      )}
    </div>
  );
}
