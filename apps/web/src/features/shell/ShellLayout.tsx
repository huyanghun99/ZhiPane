import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen } from 'lucide-react';
import { api, post } from '../../api';
import { urls, routeToUrl } from '../../nav';
import { extractText } from '../../editor/prosemirror';
import { getTheme, cycleTheme, type ThemeMode } from '../../theme';
// The palette pulls in pinyin-pro's dictionary (~hundreds of KB). Split it out
// of the entry chunk and only fetch it the first time ⌘K is used — mirrors the
// lazy pattern already used for Excalidraw / Mermaid editor blocks.
const CommandPalette = lazy(() =>
  import('../../components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
import { ShortcutsHelp } from '../../components/ShortcutsHelp';
import { Onboarding } from '../../components/Onboarding';
import { EmptyState } from '../../components/EmptyState';
import { EditorSkeleton } from '../../components/Skeleton';
import { NewPageDialog } from '../../components/NewPageDialog';
import { useToast } from '../../components/Toast';
import { useAiCompletionNotify } from '../../hooks/useAiCompletionNotify';
import { useGlobalShortcuts } from '../../hooks/useGlobalShortcuts';
import { getTemplate } from '../../editor/templates';
import { TopBar } from './TopBar';
import { KbToolbar } from './KbToolbar';
import { KnowledgeSidebar } from './KnowledgeSidebar';
import type { ModuleKey } from '../../types';
import { RightPanel } from './RightPanel';
import { useShellContext, loadLastSpace, saveLastSpace } from './useShellContext';
import { HomeView } from '../home/HomeView';
import { ArchiveCenter } from './ArchiveCenter';
import { WorkspaceSettingsModal } from './WorkspaceSettingsModal';
import { PageEditor } from '../notes/PageEditor';
import { WikiView } from '../wiki/WikiView';
import { SearchView } from '../search/SearchView';
import { AskView } from '../ask/AskView';
import { GraphView } from '../../GraphView';
import { SettingsView } from '../settings/SettingsView';
import { TasksView } from '../tasks/TasksView';
import { listProjects, listTasks, createTask, updateTask, deleteProject, createProject, updateProject, type Task, type TaskStatus, type Project } from '../tasks/api';
import { TasksSidebar, type TaskFilter } from '../tasks/components/TasksSidebar';
import { useDialog } from '../../components/Dialog';
import { NavView } from '../nav/NavView';
import type { MainRoute, PageDetail, Space, TreeNode, User, Workspace } from '../../types';

const MODULE_POSITIONS_KEY = 'zhipane:modulePositions';
const RIGHT_WIDE_KEY = 'zhipane:right-open-wide';
const RIGHT_NARROW_KEY = 'zhipane:right-open-narrow';
const isWideLayout = () => typeof window !== 'undefined' && window.innerWidth >= 1360;
function loadRightOpen(wide: boolean): boolean {
  try {
    const saved = localStorage.getItem(wide ? RIGHT_WIDE_KEY : RIGHT_NARROW_KEY);
    if (saved !== null) return saved === '1';
  } catch { /* storage may be unavailable */ }
  return wide;
}
function loadModulePositions(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(MODULE_POSITIONS_KEY) ?? sessionStorage.getItem('zp.modulePositions');
    return JSON.parse(raw || '{}');
  } catch { return {}; }
}

export function ShellLayout({ me }: { me: User }) {
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();

  const ctx = useShellContext(me);
  const { workspaces, workspacesLoaded, spaces, workspace, space, pageId, activeRoute, me: meUser } = ctx;

  const toast = useToast();
  // Phase 6: surface an "AI 已完成整理" toast when a page transitions out of
  // the pending state (client-side detection — no new backend endpoint).
  useAiCompletionNotify(space?.id);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  // Other surfaces (currently NavView) can open the one global palette with a
  // pre-filled query instead of maintaining a second search mental model.
  useEffect(() => {
    const onOpenPalette = (e: Event) => {
      const detail = (e as CustomEvent<{ query?: string }>).detail;
      setPaletteQuery(detail?.query ?? '');
      setPaletteOpen(true);
    };
    window.addEventListener('zhipane:open-palette', onOpenPalette);
    return () => window.removeEventListener('zhipane:open-palette', onOpenPalette);
  }, []);
  // Docked on wide screens, overlay on laptops. Each layout remembers its own
  // choice; narrow screens start collapsed so notes are never covered.
  const [wideLayout, setWideLayout] = useState(isWideLayout);
  const [rightOpen, setRightOpen] = useState(() => loadRightOpen(isWideLayout()));
  const centerRef = useRef<HTMLDivElement | null>(null);
  const rightScrollRef = useRef(0);
  const restoreRightScrollRef = useRef(false);
  const rightToggleRef = useRef<HTMLButtonElement | null>(null);
  const restoreRightFocusRef = useRef(false);

  useEffect(() => {
    const onResize = () => {
      const next = isWideLayout();
      if (next === wideLayout) return;
      setWideLayout(next);
      setRightOpen(loadRightOpen(next));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [wideLayout]);

  const updateRightOpen = useCallback((next: boolean) => {
    setRightOpen(next);
    try { localStorage.setItem(wideLayout ? RIGHT_WIDE_KEY : RIGHT_NARROW_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  }, [wideLayout]);
  const openRightPanel = useCallback(() => {
    rightScrollRef.current = centerRef.current?.scrollTop ?? 0;
    restoreRightScrollRef.current = true;
    updateRightOpen(true);
  }, [updateRightOpen]);
  const closeRightPanel = useCallback(() => {
    restoreRightFocusRef.current = true;
    updateRightOpen(false);
  }, [updateRightOpen]);

  useEffect(() => {
    if (rightOpen) {
      if (restoreRightScrollRef.current) {
        restoreRightScrollRef.current = false;
        if (centerRef.current) centerRef.current.scrollTop = rightScrollRef.current;
      }
      return;
    }
    if (!restoreRightFocusRef.current) return;
    restoreRightFocusRef.current = false;
    requestAnimationFrame(() => rightToggleRef.current?.focus());
  }, [rightOpen]);

  // Sidebar collapse belongs to the shell: it changes the shell-body grid
  // track, so the main column reflows instead of leaving a ~216px dead gap.
  const [sbCollapsed, setSbCollapsed] = useState<boolean>(() => {
    try { return (localStorage.getItem('zhipane:sidebar-collapsed') ?? localStorage.getItem('sb.collapsed')) === '1'; } catch { return false; }
  });
  const toggleSbCollapsed = useCallback(() => {
    setSbCollapsed((c) => {
      const next = !c;
      try { localStorage.setItem('zhipane:sidebar-collapsed', next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  }, []);
  // Article reading width preference, shared by the kb toolbar and Settings.
  const [fullWidth, setFullWidth] = useState<boolean>(() => {
    try { return (localStorage.getItem('zhipane:full-width') ?? localStorage.getItem('kb.fullWidth')) === '1'; } catch { return false; }
  });
  const toggleFullWidth = useCallback(() => {
    setFullWidth((v) => {
      const next = !v;
      try { localStorage.setItem('zhipane:full-width', next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  }, []);
  const [newPageOpen, setNewPageOpen] = useState(false);
  const [newNoteParentId, setNewNoteParentId] = useState<string | null>(null);
  const [kbSettingsOpen, setKbSettingsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState<boolean>(() => {
    try { return !(localStorage.getItem('zhipane:onboarded') ?? localStorage.getItem('ml.onboarded')); } catch { return false; }
  });

  const pathname = location.pathname;
  const isRoot = pathname === '/';
  const isSettings = pathname === '/settings';
  const isSearch = pathname === '/search';
  const wikiMatch = /^\/wiki\//.test(pathname);
  const askMatch = /^\/ask\//.test(pathname);
  const mapMatch = /^\/map\//.test(pathname);
  const spaceHomeMatch = /^\/w\/([^/]+)\/s\/([^/]+)/.test(pathname);
  const pageMatch = /^\/p\/([^/]+)/.test(pathname);
  const archiveMatch = pathname === '/archive';
  const tasksMatch = pathname === '/tasks';
  const navMatch = pathname === '/nav';

  // On-demand provisioning for accounts with no workspace yet.
  const provision = useMutation({
    mutationFn: () => post<{ workspace: Workspace; space: Space }>('/api/workspaces/provision-default', {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workspaces'] });
    }
  });
  const provisionedRef = useRef(false);
  useEffect(() => {
    if (!workspacesLoaded || provisionedRef.current) return;
    if (workspaces.length > 0) {
      provisionedRef.current = true;
      return;
    }
    provisionedRef.current = true;
    provision.mutate();
  }, [workspaces, provision]);

  const logout = useMutation({
    mutationFn: () => post('/api/auth/logout', {}),
    onSuccess: () => {
      qc.clear();
      navigate(urls.home());
    }
  });

  const [theme, setTheme] = useState<ThemeMode>(() => getTheme());
  const onToggleTheme = useCallback(() => setTheme((t) => cycleTheme(t)), []);

  // Phase 6: create a page from a template (or blank). The template only
  // pre-fills contentJson — no new backend endpoint.
  const createWithTemplate = useMutation({
    mutationFn: (templateId: string) => {
      if (!space) throw new Error('未选择空间');
      const t = getTemplate(templateId);
      return post<{ page: PageDetail }>('/api/pages', {
        spaceId: space.id,
        parentPageId: newNoteParentId ?? undefined,
        title: t.title,
        contentJson: t.contentJson,
        textContent: extractText(t.contentJson)
      });
    },
    onSuccess: async (res) => {
      await qc.invalidateQueries({ queryKey: ['page-tree', space!.id] });
      setNewPageOpen(false);
      navigate(urls.page(res.page.id));
    },
    onError: (e: Error) => toast.error(`新建失败：${e.message}`)
  });

  // `/` → redirect to the last-visited space, else the first available space.
  const lastVisited = useMemo(() => loadLastSpace(), []);
  const validLast = useMemo(
    () => (lastVisited && workspaces.some((w) => w.id === lastVisited.workspaceId) ? lastVisited : null),
    [lastVisited, workspaces]
  );
  const defaultSpacesQ = useQuery<{ spaces: Space[] }>({
    queryKey: ['spaces', workspaces[0]?.id],
    enabled: isRoot && !!workspaces[0] && !validLast,
    queryFn: () => api(`/api/spaces?workspaceId=${workspaces[0]!.id}`)
  });
  // Validate that the remembered space STILL belongs to the remembered
  // workspace. Blindly trusting it is what made workspace switching bounce
  // back to the other knowledge base's space.
  const lastSpacesQ = useQuery<{ spaces: Space[] }>({
    queryKey: ['spaces', validLast?.workspaceId],
    enabled: isRoot && !!validLast,
    queryFn: () => api(`/api/spaces?workspaceId=${validLast!.workspaceId}`)
  });
  const defaultSpaces = defaultSpacesQ.data;
  const lastSpaces = lastSpacesQ.data;
  useEffect(() => {
    if (!isRoot) return;
    if (validLast && lastSpaces) {
      const target = lastSpaces.spaces.find((s) => s.id === validLast.spaceId) ?? lastSpaces.spaces[0];
      if (target) {
        navigate(urls.spaceHome(validLast.workspaceId, target.id), { replace: true });
        return;
      }
    }
    if (!validLast && workspaces[0] && defaultSpaces?.spaces?.length) {
      navigate(urls.spaceHome(workspaces[0].id, defaultSpaces.spaces[0].id), { replace: true });
    }
  }, [isRoot, validLast, lastSpaces, workspaces, defaultSpaces, navigate]);

  const togglePalette = useCallback(() => {
    setPaletteQuery('');
    setPaletteOpen((o) => !o);
  }, []);
  const toggleShortcuts = useCallback(() => setShortcutsOpen((o) => !o), []);
  const openNewNote = useCallback((parentPageId?: string | null) => {
    setNewNoteParentId(parentPageId ?? null);
    setNewPageOpen(true);
  }, []);
  useGlobalShortcuts({
    onPalette: togglePalette,
    onNewNote: openNewNote,
    onShortcuts: toggleShortcuts,
    canNewNote: !!space,
    pageId,
    pageTitle: ctx.pageTitle
  });

  const onSelectPage = useCallback(
    (id: string) => {
      if (id) navigate(urls.page(id));
      else if (workspace && space) navigate(urls.spaceHome(workspace.id, space.id));
    },
    [navigate, workspace, space]
  );
  const onOpenPage = useCallback((id: string) => { if (id) navigate(urls.page(id)); }, [navigate]);
  const onNavigate = useCallback(
    (r: MainRoute) => navigate(routeToUrl(r, workspace?.id, space?.id)),
    [navigate, workspace, space]
  );

  // P2-2: remember the last position (URL) per module — the state is declared
  // here; the recording effect + wrapped navigator are defined after `moduleKey`.
  const [modulePositions, setModulePositions] = useState<Record<string, string>>(() => loadModulePositions());
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const onNewNote = useCallback(() => { if (space) openNewNote(); }, [space, openNewNote]);
  const onRunSearch = useCallback((q: string) => navigate(urls.search(q, space?.id)), [navigate, space]);
  const onPickWorkspace = useCallback(
    async (w: Workspace) => {
      let sp = await api<{ spaces: Space[] }>(`/api/spaces?workspaceId=${w.id}`);
      // Legacy knowledge bases created before default-space provisioning can
      // have zero spaces. Heal them on first switch instead of falling back to
      // "/" (whose redirect would snap back to the previous workspace).
      if (!sp.spaces?.length) {
        await post('/api/spaces', { workspaceId: w.id, name: '默认空间', spaceKind: 'area' });
        sp = await api<{ spaces: Space[] }>(`/api/spaces?workspaceId=${w.id}`);
        qc.invalidateQueries({ queryKey: ['spaces', w.id] });
      }
      const first = sp.spaces?.[0];
      if (!first) { toast.error('该知识库暂无可用空间'); return; }
      // A task from the previous knowledge base must never stay open in the
      // newly selected one (its id would resolve to nothing / the wrong row).
      setSelectedTask(null);
      // Persist BEFORE navigating: the "/" redirect and context-less routes
      // read this, otherwise they would resolve to the previous workspace.
      saveLastSpace({ workspaceId: w.id, spaceId: first.id });
      if (activeRoute === 'tasks' || activeRoute === 'nav') {
        // Stay in the current workspace-scoped module; a same-path navigate
        // refreshes location.key so useShellContext re-resolves the scope.
        qc.invalidateQueries();
        navigate(location.pathname + location.search);
        toast.success(`已切换到「${w.name}」`);
      } else {
        navigate(urls.spaceHome(w.id, first.id));
      }
    },
    [navigate, qc, toast, activeRoute, location.pathname, location.search]
  );
  const onPickSpace = useCallback(
    (s: Space) => {
      if (workspace) navigate(urls.spaceHome(workspace.id, s.id));
    },
    [navigate, workspace]
  );
  const onLogout = useCallback(() => logout.mutate(), [logout]);

  // R2-3: lift the task module's filter + selection to the shell so the sidebar
  // (rendered in the shell column, in parallel with the knowledge sidebar) and the
  // task workbench stay in sync, and the filter survives module switches.
  const dialog = useDialog();

  // Space creation from the breadcrumb dropdown. Persist the new space as the
  // last-visited one so "/" and context-less routes stay in this workspace.
  const onCreateSpace = useCallback(async () => {
    if (!workspace) return;
    const name = await dialog.prompt({
      title: '新建空间', placeholder: '输入空间名称', confirmText: '创建'
    });
    if (!name?.trim()) return;
    try {
      const r = await post<{ space: Space }>('/api/spaces', {
        workspaceId: workspace.id, name: name.trim(), spaceKind: 'area'
      });
      await qc.invalidateQueries({ queryKey: ['spaces', workspace.id] });
      saveLastSpace({ workspaceId: workspace.id, spaceId: r.space.id });
      navigate(urls.spaceHome(workspace.id, r.space.id));
      toast.success('空间已创建');
    } catch (e) {
      toast.error(`创建失败：${(e as Error).message}`);
    }
  }, [workspace, dialog, qc, navigate, toast]);

  const TASK_FILTER_KEY = 'zp.taskFilter';
  const [taskFilter, setTaskFilter] = useState<TaskFilter>(() => {
    try { const v = sessionStorage.getItem(TASK_FILTER_KEY); if (v) return v as TaskFilter; } catch { /* ignore */ }
    return 'inbox';
  });
  const onTaskFilterChange = useCallback((f: TaskFilter) => {
    setTaskFilter(f);
    try { sessionStorage.setItem(TASK_FILTER_KEY, f); } catch { /* ignore */ }
  }, []);
  const selectedTaskId = selectedTask?.id ?? null;
  const onSelectTask = useCallback((t: Task | null) => setSelectedTask(t), []);

  // Tasks data for the shell-level sidebar (query keys are shared with TasksView
  // so React Query dedupes the network requests).
  const tasksWsForSidebar = workspace ?? workspaces[0] ?? null;
  const sidebarTasksQ = useQuery({ queryKey: ['tasks-all', tasksWsForSidebar?.id], enabled: !!tasksWsForSidebar && activeRoute === 'tasks', queryFn: () => listTasks(tasksWsForSidebar!.id, {}) });
  const sidebarProjectsQ = useQuery({ queryKey: ['tasks-projects', tasksWsForSidebar?.id], enabled: !!tasksWsForSidebar && activeRoute === 'tasks', queryFn: () => listProjects(tasksWsForSidebar!.id) });
  const sidebarTasks = sidebarTasksQ.data?.tasks ?? [];
  const sidebarProjects = sidebarProjectsQ.data?.projects ?? [];

  // A project deleted in an earlier session can leave a stale `p_<id>` filter
  // in sessionStorage. Clear it once projects are known so quick-add never
  // targets a missing project (and the sidebar doesn't show a phantom view).
  useEffect(() => {
    if (activeRoute !== 'tasks' || sidebarProjectsQ.isLoading) return;
    if (typeof taskFilter === 'string' && taskFilter.startsWith('p_')) {
      const id = taskFilter.slice(2);
      if (!sidebarProjects.some((p) => p.id === id)) {
        setTaskFilter('inbox');
        try { sessionStorage.setItem(TASK_FILTER_KEY, 'inbox'); } catch { /* ignore */ }
      }
    }
  }, [activeRoute, sidebarProjectsQ.isLoading, taskFilter, sidebarProjects]);

  const invalidateSidebar = useCallback(() => {
    const id = tasksWsForSidebar?.id;
    if (!id) return;
    qc.invalidateQueries({ queryKey: ['tasks-all', id] });
    qc.invalidateQueries({ queryKey: ['tasks-projects', id] });
  }, [qc, tasksWsForSidebar]);

  const sidebarCreateTask = useMutation({ mutationFn: (input: Partial<Task>) => createTask(tasksWsForSidebar!.id, input), onSuccess: invalidateSidebar, onError: (e) => toast.error(`创建失败：${(e as Error).message}`) });
  const sidebarUpdateTask = useMutation({ mutationFn: ({ id, input }: { id: string; input: Partial<Task> }) => updateTask(tasksWsForSidebar!.id, id, input), onSuccess: invalidateSidebar, onError: (e) => toast.error(`更新失败：${(e as Error).message}`) });
  const sidebarCreateProject = useMutation({ mutationFn: (input: Partial<Project>) => createProject(tasksWsForSidebar!.id, input), onSuccess: () => qc.invalidateQueries({ queryKey: ['tasks-projects', tasksWsForSidebar?.id] }), onError: (e) => toast.error(`项目创建失败：${(e as Error).message}`) });
  const sidebarUpdateProject = useMutation({ mutationFn: ({ id, input }: { id: string; input: Partial<Project> }) => updateProject(tasksWsForSidebar!.id, id, input), onSuccess: () => qc.invalidateQueries({ queryKey: ['tasks-projects', tasksWsForSidebar?.id] }), onError: (e) => toast.error(`项目更新失败：${(e as Error).message}`) });
  const sidebarDeleteProjectMut = useMutation({ mutationFn: (id: string) => deleteProject(tasksWsForSidebar!.id, id), onSuccess: () => qc.invalidateQueries({ queryKey: ['tasks-projects', tasksWsForSidebar?.id] }), onError: (e) => toast.error(`项目删除失败：${(e as Error).message}`) });

  const sidebarAddTask = useCallback((title: string) => {
    const status: TaskStatus = (typeof taskFilter === 'string' && ['inbox', 'today', 'next', 'scheduled', 'waiting', 'someday'].includes(taskFilter)) ? (taskFilter as TaskStatus) : 'inbox';
    // sessionStorage can hold a filter pointing at a project that was deleted.
    // Sending that id caused a FK 500 on the server ("快捷创建任务失败"), so
    // only forward a project that actually exists right now.
    const candidate = typeof taskFilter === 'string' && taskFilter.startsWith('p_') ? taskFilter.slice(2) : null;
    const projectId = candidate && sidebarProjects.some((p) => p.id === candidate) ? candidate : null;
    sidebarCreateTask.mutate({ title, status, projectId });
  }, [sidebarCreateTask, taskFilter, sidebarProjects]);

  const sidebarToggleStatus = useCallback((task: Task) => {
    const done = task.status === 'done';
    sidebarUpdateTask.mutate({ id: task.id, input: done ? { status: 'inbox', progress: 0, completedAt: null } : { status: 'done', progress: 100, completedAt: new Date().toISOString() } });
  }, [sidebarUpdateTask]);

  const sidebarDeleteProjectHandler = useCallback(async (p: Project) => {
    const ok = await dialog.confirm({ title: `删除项目「${p.name}」？`, message: '相关任务将变为未分类。', confirmText: '删除', danger: true });
    if (ok) sidebarDeleteProjectMut.mutate(p.id);
  }, [dialog, sidebarDeleteProjectMut]);

  // Tree for the command palette (instant title search within the current space).
  const { data: treeData } = useQuery<{ tree: TreeNode[] }>({
    queryKey: ['page-tree', space?.id],
    enabled: !!space,
    queryFn: () => api(`/api/pages/tree?spaceId=${space!.id}`)
  });

  const renderCenter = () => {
    if (isSettings) return <SettingsView me={meUser} onLogout={onLogout} fullWidth={fullWidth} onToggleFullWidth={toggleFullWidth} />;
    if (archiveMatch) return <ArchiveCenter space={space} workspace={workspace} workspaces={workspaces} onNavigate={onNavigate} />;
    if (tasksMatch) {
      // /tasks carries no workspaceId in the URL; fall back to the first
      // available workspace so the workbench can resolve its scope.
      const tasksWs = workspace ?? workspaces[0] ?? null;
      if (ctx.isResolving) return <EditorSkeleton />;
      if (!tasksWs) return <AccessDenied onGoHome={() => onNavigate('home')} />;
      return (
        <TasksView
          workspace={tasksWs}
          filter={taskFilter}
          selectedTask={selectedTask}
          onSelectTask={onSelectTask}
          onFilterChange={onTaskFilterChange}
        />
      );
    }

    if (navMatch) {
      const navWs = workspace ?? workspaces[0] ?? null;
      if (ctx.isResolving) return <EditorSkeleton />;
      if (!navWs) return <AccessDenied onGoHome={() => onNavigate('home')} />;
      return <NavView workspace={navWs} />;
    }

    if (wikiMatch) {
      if (ctx.isResolving) return <EditorSkeleton />;
      if (!space) return <AccessDenied onGoHome={() => onNavigate('home')} />;
      return <WikiView space={space} onOpenPage={onOpenPage} />;
    }
    if (askMatch) {
      if (ctx.isResolving) return <EditorSkeleton />;
      if (!workspace || !space) return <AccessDenied onGoHome={() => onNavigate('home')} />;
      return <AskView workspace={workspace} space={space} onOpenPage={onOpenPage} />;
    }
    if (mapMatch) {
      if (ctx.isResolving) return <EditorSkeleton />;
      if (!space) return <AccessDenied onGoHome={() => onNavigate('home')} />;
      return <GraphView space={space} onOpenPage={onOpenPage} />;
    }
    if (isSearch) {
      if (ctx.isResolving) return <EditorSkeleton />;
      if (!workspace || !space) return <AccessDenied onGoHome={() => onNavigate('home')} />;
      const q = new URLSearchParams(location.search).get('q') ?? undefined;
      return (
        <SearchView
          workspace={workspace}
          space={space}
          spaces={spaces}
          initialQuery={q}
          onOpenPage={onOpenPage}
        />
      );
    }
    if (pageMatch) {
      if (ctx.isResolving) return <EditorSkeleton />;
      if (!workspace || !space) return <AccessDenied onGoHome={() => onNavigate('home')} />;
      return <PageEditor workspace={workspace} space={space} pageId={pageId!} onSelectPage={onSelectPage} />;
    }
    if (spaceHomeMatch) {
      if (ctx.isResolving) return <EditorSkeleton />;
      if (!workspace || !space) return <AccessDenied onGoHome={() => onNavigate('home')} />;
      return (
        <HomeView
          workspace={workspace}
          space={space}
          onSelectPage={onSelectPage}
          onNavigate={onNavigate}
          onNewNote={onNewNote}
        />
      );
    }
    if (isRoot) {
      const scopeQ = validLast ? lastSpacesQ : defaultSpacesQ;
      const scopeError = scopeQ.error as Error | null;
      return (
        <EmptyState
          icon={<BookOpen size={40} />}
          title={scopeError ? '空间加载失败' : '选择一个空间开始'}
          hint={scopeError ? (scopeError.message || '加载空间失败，请重试。') : '在左侧选择或创建知识库与空间。'}
          action={(
            <div className="home-empty-actions">
              {scopeError && <button className="ghost sm" onClick={() => void scopeQ.refetch()}>重试</button>}
              <button className="primary sm" onClick={onCreateSpace}>新建空间</button>
            </div>
          )}
        />
      );
    }
    return (
      <EmptyState
        icon={<BookOpen size={40} />}
        title="页面不存在"
        hint="返回首页或选择一个空间。"
        action={<button className="primary sm" onClick={() => onNavigate('home')}>返回首页</button>}
      />
    );
  };

  const showRight = pageMatch && !!workspace && !!space;

  // /settings is a GLOBAL settings page (account / AI provider / preferences),
  // not knowledge-base scoped. Give it its own module so the KB sidebar, the
  // KB toolbar and the workspace picker all stay out of the way.
  const moduleKey: ModuleKey =
    activeRoute === 'settings' ? 'settings'
      : activeRoute === 'tasks' ? 'tasks'
        : activeRoute === 'nav' ? 'nav' : 'kb';
  // Scope remembered positions by workspace: a saved /tasks URL from KB A must
  // never send the user back there after switching to KB B.
  const modulePosKey = useCallback(
    (mod: ModuleKey) => workspace?.id ? `${workspace.id}:${mod}` : mod,
    [workspace?.id]
  );

  // P2-2: remember the last position (URL) per module so switching back restores
  // where the user left off instead of "restarting" at the module root.
  useEffect(() => {
    const url = location.pathname + location.search;
    const key = modulePosKey(moduleKey);
    setModulePositions((prev) => {
      if (prev[key] === url) return prev;
      const next = { ...prev, [key]: url };
      try { sessionStorage.setItem(MODULE_POSITIONS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, [moduleKey, modulePosKey, location.pathname, location.search]);

  const MODULE_ROOT_TO_KEY: Partial<Record<MainRoute, ModuleKey>> = { home: 'kb', tasks: 'tasks', nav: 'nav' };
  const onNavigateWrapped = useCallback((r: MainRoute) => {
    const mod = MODULE_ROOT_TO_KEY[r];
    if (mod) {
      const saved = modulePositions[modulePosKey(mod)];
      const cur = location.pathname + location.search;
      if (saved && saved === cur) return;
      if (saved) { navigate(saved); return; }
    }
    onNavigate(r);
  }, [onNavigate, navigate, modulePositions, modulePosKey, location.pathname, location.search]);


  // Only show the skeleton while the scope query is genuinely in flight. An
  // error or an empty result must fall through to the root empty state so the
  // user always has a way out instead of staring at a permanent skeleton.
  const rootScopeQuery = validLast ? lastSpacesQ : defaultSpacesQ;
  const rootScopePending = isRoot
    && (!!validLast || !!workspaces[0])
    && !rootScopeQuery.isFetched;

  // IMPORTANT: this early return MUST come after every hook call above. Placing
  // it before `switchModule` made the `/` render call fewer hooks than the
  // non-root renders, which throws "Rendered fewer hooks than expected".
  if (rootScopePending) {
    return (
      <div className="app-shell-3 shell-skeleton" aria-hidden="true">
        <div className="topbar">
          <div className="topbar-left">
            <span className="skel-chrome brand" />
            <span className="skel-chrome line short" />
          </div>
          <span className="skel-chrome search" />
          <div className="topbar-right">
            <span className="skel-chrome tab" /><span className="skel-chrome tab" /><span className="skel-chrome tab" />
            <span className="skel-chrome avatar" />
          </div>
        </div>
        <div className="shell-body">
          <div className="sidebar">
            <span className="skel-chrome line" /><span className="skel-chrome line" /><span className="skel-chrome line short" />
            <span className="skel-chrome line" /><span className="skel-chrome line" />
          </div>
          <div className="main-col">
            <div className="skeleton-center">
              <span className="skel-chrome title" />
              <span className="skel-chrome card" />
              <span className="skel-chrome card" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`app-shell-3${moduleKey === 'nav' ? ' nav-module' : ''}${moduleKey === 'settings' ? ' settings-module' : ''}`}>
      <TopBar
        module={moduleKey}
        workspace={workspace}
        workspaces={workspaces}
        onPickWorkspace={onPickWorkspace}
        onOpenKbSettings={() => setKbSettingsOpen(true)}
        onOpenPalette={() => setPaletteOpen(true)}
        onNavigate={onNavigateWrapped}
        me={meUser}
        theme={theme}
        onToggleTheme={onToggleTheme}
        onLogout={onLogout}
      />

      <div className={`shell-body${moduleKey === 'kb' && sbCollapsed ? ' sb-collapsed' : ''}${fullWidth ? ' kb-full-width' : ''}`}>
        {moduleKey === 'kb' && (
          <KnowledgeSidebar
            workspace={workspace}
            space={space}
            spaces={spaces}
            workspaces={workspaces}
            route={activeRoute}
            selectedPageId={pageId}
            onPickSpace={onPickSpace}
            onSelectPage={onSelectPage}
            onNavigate={onNavigate}
            onNewNote={onNewNote}
            onCreateSpace={onCreateSpace}
            collapsed={sbCollapsed}
            onToggleCollapsed={toggleSbCollapsed}
          />
        )}
        {moduleKey === 'tasks' && tasksWsForSidebar && (
          <TasksSidebar
            tasks={sidebarTasks}
            projects={sidebarProjects}
            filter={taskFilter}
            onFilterChange={onTaskFilterChange}
            onAddTask={sidebarAddTask}
            onSelectTask={onSelectTask}
            onToggleStatus={sidebarToggleStatus}
            onAddProject={(name, color) => sidebarCreateProject.mutate({ name, color })}
            onUpdateProject={(id, updates) => sidebarUpdateProject.mutate({ id, input: updates })}
            onDeleteProject={sidebarDeleteProjectHandler}
            selectedTaskId={selectedTaskId}
          />
        )}
        {/* Nav module has no shell-level sidebar; its controls live in NavView. */}

        <div className="main-col">
          <div className="center-and-right">
            {/* Breadcrumbs occupy the first grid row of the centre column; the
                right outline panel spans both rows, making it exactly as tall
                as the left sidebar. */}
            {moduleKey === 'kb' && (
              <KbToolbar
                space={space}
                spaces={spaces ?? []}
                route={activeRoute}
                pageId={pageId}
                pageTitle={ctx.pageTitle}
                tree={treeData?.tree ?? []}
                onSwitchSpace={(spId) => { const sp = spaces?.find((s) => s.id === spId); if (sp) onPickSpace(sp); }}
                onCreateSpace={onCreateSpace}
                onCreateNote={openNewNote}
                onOpenKbSettings={() => setKbSettingsOpen(true)}
                fullWidth={fullWidth}
                onToggleFullWidth={toggleFullWidth}
                showRightPanel={showRight}
                rightOpen={rightOpen}
                rightToggleRef={rightToggleRef}
                onToggleRight={openRightPanel}
              />
            )}
            <div className="center" ref={centerRef}>{renderCenter()}</div>

            {showRight && (
              <>
                <div className={`right-region${rightOpen ? '' : ' collapsed'}`}>
                  <RightPanel
                    workspace={workspace!}
                    space={space!}
                    pageId={pageId!}
                    onOpenPage={onOpenPage}
                    onClose={closeRightPanel}
                  />
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {kbSettingsOpen && workspace && (
        <WorkspaceSettingsModal workspace={workspace} space={space} onClose={() => setKbSettingsOpen(false)} />
      )}

      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open
            onClose={() => setPaletteOpen(false)}
            tree={treeData?.tree ?? []}
            onSelectPage={onSelectPage}
            onNavigate={onNavigate}
            onNewNote={onNewNote}
            onRunSearch={onRunSearch}
            workspaceId={workspace?.id ?? ''}
            spaceId={space?.id}
            onOpenTask={(id) => {
              // TasksView resolves the id once its workspace query is ready,
              // then removes the param so refreshes don't reopen the panel.
              navigate(`${urls.tasks()}?taskId=${encodeURIComponent(id)}`);
            }}
            initialQuery={paletteQuery}
          />
        </Suspense>
      )}

      {newPageOpen && (
        <NewPageDialog
          onClose={() => setNewPageOpen(false)}
          onCreate={(id) => createWithTemplate.mutate(id)}
        />
      )}

      <ShortcutsHelp open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      {showOnboarding && (activeRoute === 'home' || activeRoute === 'page') && (
        <Onboarding onClose={() => setShowOnboarding(false)} onCreateSpace={() => { void onCreateSpace(); }} />
      )}
    </div>
  );
}

function AccessDenied({ onGoHome }: { onGoHome: () => void }) {
  return (
    <EmptyState
      icon={<BookOpen size={40} />}
      title="空间不存在或无权访问"
      hint="它可能已被删除，或你当前的账号无权访问。请返回首页或选择一个空间。"
      action={<button className="primary sm" onClick={onGoHome}>返回首页</button>}
    />
  );
}
