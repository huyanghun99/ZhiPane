import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Calendar as CalendarIcon, BarChart2 as GanttIcon, Columns as KanbanIcon,
  ChevronLeft, ChevronRight, CalendarDays, Plus, X
} from 'lucide-react';
import type { PageDetail, Workspace } from '../../types';
import { post, listSpaces } from '../../api';
import { urls } from '../../nav';
import { useToast } from '../../components/Toast';
import { useSlidingPill } from '../../hooks/useSlidingPill';
import {
  GTD_COLUMNS,
  listProjects, createProject, updateProject,
  listTasks, createTask, updateTask, deleteTask, duplicateTask,
  linkTaskPage,
  type Task, type TaskStatus, type Project,
  type ViewMode, type CalendarMode
} from './api';
import { isTodayTask, type TaskFilter } from './components/TasksSidebar';
import { RightPanel } from './components/RightPanel';
import { KanbanView } from './components/KanbanView';
import { CalendarView } from './components/CalendarView';
import { GanttView } from './components/GanttView';
import { ConfirmModal } from './components/ConfirmModal';
import { ProjectModal } from './components/ProjectModal';
import { addDays, addMonths, format, startOfDay, endOfDay } from './dateUtils';

// Static, render-independent constants — hoisted so they are built once
// instead of on every render.
const GTD_STATUS_KEYS = new Set<string>(GTD_COLUMNS.map((c) => c.key));
const NAV_ITEMS: { id: ViewMode; label: string; icon: typeof CalendarIcon }[] = [
  { id: 'calendar', label: '日历', icon: CalendarIcon },
  { id: 'gantt', label: '甘特图', icon: GanttIcon },
  { id: 'kanban', label: '看板', icon: KanbanIcon }
];

export function TasksView({ workspace, filter, selectedTask, onSelectTask, onFilterChange }: {
  workspace: Workspace;
  filter: TaskFilter;
  selectedTask: Task | null;
  onSelectTask: (t: Task | null) => void;
  onFilterChange?: (f: TaskFilter) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const workspaceId = workspace.id;
  const setSelectedTask = onSelectTask;
  const openedFromUrlRef = useRef<string | null>(null);

  const [view, setView] = useState<ViewMode>('kanban');
  const viewPill = useSlidingPill(view);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [currentDate, setCurrentDate] = useState<Date>(new Date());
  const [calendarMode, setCalendarMode] = useState<CalendarMode>('week');
  const [filterStart, setFilterStart] = useState<string>(format(startOfDay(new Date()), 'yyyy-MM-dd'));
  const [filterEnd, setFilterEnd] = useState<string>(format(addDays(new Date(), 14), 'yyyy-MM-dd'));
  const [confirm, setConfirm] = useState<{ open: boolean; title: string; message: string; onConfirm: () => void } | null>(null);
  const [projModal, setProjModal] = useState<{ open: boolean; project: Project | null }>({ open: false, project: null });

  const projectsQ = useQuery({ queryKey: ['tasks-projects', workspaceId], queryFn: () => listProjects(workspaceId) });
  const projects = projectsQ.data?.projects ?? [];

  // All tasks are loaded once; the kanban / calendar / gantt views render the
  // full set so every status and date stays visible (R3-2). The sidebar filter
  // only drives the rail's own selection, not the workbench data.
  const allTasksQ = useQuery({
    queryKey: ['tasks-all', workspaceId],
    queryFn: () => listTasks(workspaceId, {})
  });
  const allTasks = allTasksQ.data?.tasks ?? [];

  // Same scope rules as the rail: project selections and GTD buckets show
  // active tasks only; "today" shares the sidebar's single isTodayTask rule.
  const scopedTasks = useMemo(() => {
    if (filter.startsWith('p_')) {
      const projectId = filter.slice(2);
      return allTasks.filter((t) => t.projectId === projectId && t.status !== 'done' && t.status !== 'cancelled');
    }
    if (filter === 'all') return allTasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    if (filter === 'today') return allTasks.filter(isTodayTask);
    return allTasks.filter((t) => t.status === filter);
  }, [allTasks, filter]);

  // Kanban keeps every column so tasks can still be dragged across statuses;
  // project selections and the date-based views follow the sidebar scope.
  const visibleTasks = useMemo(
    () => (filter.startsWith('p_') || view !== 'kanban' ? scopedTasks : allTasks),
    [filter, view, allTasks, scopedTasks]
  );

  // The task right panel now resolves notes from every active space of the
  // workspace itself (grouped by space). Never pick a hard-coded "first space"
  // here: a task without an explicit space must not borrow another space's
  // notes. Keep the spaces query only as the creation target for output notes.
  const spacesQ = useQuery({
    queryKey: ['spaces', workspaceId],
    queryFn: () => listSpaces(workspaceId)
  });
  const activeSpaces = (spacesQ.data?.spaces ?? []).filter(
    (s) => s.workspaceId === workspaceId && s.lifecycleStatus !== 'archived'
  );

  const review = useMemo(() => {
    const now = Date.now();
    const weekMs = 7 * 24 * 60 * 60 * 1000;
    const active = allTasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    const plannedProjectIds = new Set(active.filter((t) => ['next', 'today', 'scheduled'].includes(t.status)).map((t) => t.projectId));
    return {
      done: allTasks.filter((t) => t.status === 'done' && t.completedAt && now - new Date(t.completedAt).getTime() < weekMs).length,
      overdue: active.filter((t) => t.dueDate && new Date(t.dueDate).getTime() < now).length,
      waiting: active.filter((t) => t.status === 'waiting' && now - new Date(t.updatedAt).getTime() > weekMs).length,
      stalledProjects: projects.filter((p) => !p.archived && !plannedProjectIds.has(p.id)).length
    };
  }, [allTasks, projects]);

  const invalidate = useCallback(() => {
    // Only ['tasks-all', workspaceId] exists as a query; invalidating a
    // non-existent ['tasks', workspaceId] key was a no-op.
    qc.invalidateQueries({ queryKey: ['tasks-all', workspaceId] });
  }, [qc, workspaceId]);

  // "生成成果笔记" action on the done toast: create a note, link it back as an
  // output, then jump straight into the editor. No confirmation dialog.
  const generateOutputNote = useCallback(async (task: Task) => {
    // Trust the task's own space when present; only an unscoped task falls back
    // to the first ACTIVE space of THIS workspace (never a blind spaces[0]).
    const spaceId = task.spaceId || activeSpaces[0]?.id;
    if (!spaceId) {
      toast.error('当前工作区没有可用于创建成果笔记的空间');
      return;
    }
    try {
      const { page } = await post<{ page: PageDetail }>('/api/pages', {
        spaceId,
        title: `《「${task.title}」成果》`,
        textContent: ''
      });
      await linkTaskPage(workspaceId, task.id, { pageId: page.id, relationType: 'output' });
      qc.invalidateQueries({ queryKey: ['task-links', workspaceId, task.id] });
      qc.invalidateQueries({ queryKey: ['page-tree', spaceId] });
      navigate(urls.page(page.id));
    } catch (e) {
      toast.error(`生成成果笔记失败：${(e as Error).message}`);
    }
  }, [activeSpaces, workspaceId, qc, navigate, toast]);

  const createTaskMut = useMutation({
    mutationFn: (input: Partial<Task>) => createTask(workspaceId, input),
    onSuccess: () => { invalidate(); },
    onError: (e: Error) => toast.error(`创建失败：${e.message}`)
  });
  const updateTaskMut = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<Task> }) => updateTask(workspaceId, id, input),
    onSuccess: () => invalidate(),
    onError: (e: Error) => toast.error(`更新失败：${e.message}`)
  });
  const deleteTaskMut = useMutation({
    mutationFn: (id: string) => deleteTask(workspaceId, id),
    onSuccess: () => { invalidate(); setSelectedTask(null); },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`)
  });
  const duplicateMut = useMutation({
    mutationFn: ({ id, overrides }: { id: string; overrides: Partial<Task> }) => duplicateTask(workspaceId, id, overrides),
    onSuccess: () => invalidate(),
    onError: (e: Error) => toast.error(`复制失败：${e.message}`)
  });
  const createProjectMut = useMutation({
    mutationFn: (input: Partial<Project>) => createProject(workspaceId, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tasks-projects', workspaceId] }),
    onError: (e: Error) => toast.error(`项目创建失败：${e.message}`)
  });
  const updateProjectMut = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<Project> }) => updateProject(workspaceId, id, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tasks-projects', workspaceId] }),
    onError: (e: Error) => toast.error(`项目更新失败：${e.message}`)
  });
  // --- task handlers ------------------------------------------------------

  // Recurrence is derived server-side on completion; editing the parent must
  // never delete/recreate its instances (that used to erase completion history).
  const updateTaskHandler = useCallback((id: string, updates: Partial<Task>) => {
    const before = allTasks.find((t) => t.id === id);
    updateTaskMut.mutate({ id, input: updates }, {
      onSuccess: () => {
        if (updates.status === 'done' && before && before.status !== 'done') {
          toast.success('任务已完成', {
            action: { label: '生成成果笔记', onClick: () => { void generateOutputNote(before); } },
            duration: 8000
          });
        }
      }
    });
  }, [updateTaskMut, allTasks, toast, generateOutputNote]);

  const addTask = useCallback((title: string, overrides: Partial<Task> = {}) => {
    const status: TaskStatus = GTD_STATUS_KEYS.has(filter) ? (filter as TaskStatus) : 'inbox';
    const candidate = typeof filter === 'string' && filter.startsWith('p_') ? filter.slice(2) : null;
    const projectId = candidate && projects.some((p) => p.id === candidate) ? candidate : null;
    createTaskMut.mutate({ title, status, projectId, ...overrides });
  }, [createTaskMut, filter, projects]);

  const addSubtasks = useCallback((subs: Partial<Task>[]) => {
    for (const s of subs) createTaskMut.mutate(s);
  }, [createTaskMut]);

  const toggleStatus = useCallback((task: Task) => {
    const done = task.status === 'done';
    updateTaskMut.mutate({ id: task.id, input: done
      ? { status: 'inbox', progress: 0, completedAt: null }
      : { status: 'done', progress: 100, completedAt: new Date().toISOString() }
    }, {
      onSuccess: () => {
        if (!done) {
          toast.success('任务已完成', {
            action: { label: '生成成果笔记', onClick: () => { void generateOutputNote(task); } },
            duration: 8000
          });
        }
      }
    });
  }, [updateTaskMut, toast, generateOutputNote]);

  const deleteTaskHandler = useCallback((id: string) => {
    setConfirm({
      open: true,
      title: '确认删除任务',
      message: '确定要删除此任务吗？相关子任务和分段也会一并删除，删除后可在回收站恢复。',
      onConfirm: () => {
        const childIds = allTasks.filter((t) => t.parentTaskId === id).map((t) => t.id);
        for (const cid of childIds) deleteTaskMut.mutate(cid);
        deleteTaskMut.mutate(id);
      }
    });
  }, [allTasks, deleteTaskMut]);

  const duplicateTaskHandler = useCallback((id: string, overrides: Partial<Task> = {}) => {
    duplicateMut.mutate({ id, overrides });
  }, [duplicateMut]);

  // --- gantt/calendar range helpers --------------------------------------

  const handleAutoFitRange = useCallback(() => {
    const scheduled = allTasks.filter((t) => t.startDate && (t.status === 'scheduled' || t.status === 'done'));
    if (scheduled.length === 0) return;
    const times = scheduled.flatMap((t) => {
      const s = new Date(t.startDate!);
      const e = t.endDate ? new Date(t.endDate) : s;
      return [s, e];
    });
    const min = startOfDay(new Date(Math.min(...times.map((d) => d.getTime()))));
    min.setDate(min.getDate() - 1);
    const max = endOfDay(new Date(Math.max(...times.map((d) => d.getTime()))));
    max.setDate(max.getDate() + 2);
    setFilterStart(format(min, 'yyyy-MM-dd'));
    setFilterEnd(format(max, 'yyyy-MM-dd'));
  }, [allTasks]);

  const selectedTaskId = selectedTask?.id ?? null;

  // Keep selected task in sync with the latest server data.
  useEffect(() => {
    if (!selectedTask) return;
    const fresh = allTasks.find((t) => t.id === selectedTask.id);
    if (fresh && fresh !== selectedTask) setSelectedTask(fresh);
  }, [allTasks, selectedTask]);

  // Deep link from the global palette: /tasks?taskId=<id>. Resolve it once the
  // task list is loaded, then drop the query so a refresh never reopens it.
  const urlTaskId = new URLSearchParams(location.search).get('taskId');
  useEffect(() => {
    if (!urlTaskId || allTasksQ.isLoading) return;
    const marker = `${location.key}:${urlTaskId}`;
    if (openedFromUrlRef.current === marker) return;
    const hit = allTasks.find((t) => t.id === urlTaskId);
    if (hit) setSelectedTask(hit);
    openedFromUrlRef.current = marker;
    const params = new URLSearchParams(location.search);
    params.delete('taskId');
    const search = params.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : '' }, { replace: true });
  }, [urlTaskId, allTasksQ.isLoading, allTasks, location.key, location.pathname, location.search, navigate, setSelectedTask]);

  if (projectsQ.isLoading || allTasksQ.isLoading) {
    return (
      <div className="tasks-view">
        <div className="tasks-main">
          <div className="tasks-skeleton-bar" />
          <div className="tasks-skeleton-grid">
            {Array.from({ length: 6 }, (_, i) => <div key={i} className="tasks-skeleton-card" />)}
          </div>
        </div>
      </div>
    );
  }
  if (projectsQ.isError || allTasksQ.isError) {
    const msg = (projectsQ.error as Error)?.message ?? (allTasksQ.error as Error)?.message ?? '加载失败';
    return (
      <div className="tasks-view">
        <div className="tasks-error">
          <p>任务加载失败：{msg}</p>
          <button className="btn-primary" onClick={() => { projectsQ.refetch(); allTasksQ.refetch(); }}>重试</button>
        </div>
      </div>
    );
  }

  return (
    <div className="tasks-view">
      <div className="tasks-main">
        {reviewOpen && (
          <div className="tasks-review">
            <b>过去 7 天回顾</b>
            <span>完成 {review.done}</span>
            <span>逾期 {review.overdue}</span>
            <span>等待超 7 天 {review.waiting}</span>
            <span>无下一步的项目 {review.stalledProjects}</span>
          </div>
        )}
        <div className="tasks-toolbar">
          <div className="tasks-viewswitch segmented active-pill" ref={viewPill.containerRef}>
            <span className="segmented-pill" style={viewPill.pillStyle} aria-hidden="true" />
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => (
              <button key={id} className={view === id ? 'active' : ''} onClick={() => setView(id)}>
                <Icon size={14} /> {label}
              </button>
            ))}
          </div>

          {filter.startsWith('p_') && (
            <div className="tasks-filter-chip">
              <span
                className="tasks-filter-chip-dot"
                style={{ background: projects.find((p) => `p_${p.id}` === filter)?.color }}
              />
              项目：{projects.find((p) => `p_${p.id}` === filter)?.name ?? '已选项目'}
              <button className="tasks-filter-chip-clear" title="清除筛选" onClick={() => onFilterChange?.('all')}>
                <X size={13} /> 清除筛选
              </button>
            </div>
          )}

          <div className="tasks-toolbar-right">
            <button className={`ghost sm${reviewOpen ? ' is-active' : ''}`} onClick={() => setReviewOpen((v) => !v)}>周回顾</button>
            {view === 'calendar' ? (
              <div className="tasks-calnav">
                <button className="icon-btn" onClick={() => setCurrentDate((d) => calendarMode === 'month' ? addMonths(d, -1) : addDays(d, calendarMode === 'week' ? -7 : -1))}>
                  <ChevronLeft size={18} />
                </button>
                <span className="tasks-calnav-label">
                  {format(currentDate, calendarMode === 'month' ? 'yyyy年 MM月' : 'yyyy年 MM月 dd日')}
                </span>
                <button className="icon-btn" onClick={() => setCurrentDate((d) => calendarMode === 'month' ? addMonths(d, 1) : addDays(d, calendarMode === 'week' ? 7 : 1))}>
                  <ChevronRight size={18} />
                </button>
                <div className="tasks-mode-switch">
                  {(['day', 'week', 'month'] as CalendarMode[]).map((m) => (
                    <button key={m} className={calendarMode === m ? 'active' : ''} onClick={() => setCalendarMode(m)}>
                      {m === 'day' ? '日' : m === 'week' ? '周' : '月'}
                    </button>
                  ))}
                </div>
              </div>
            ) : view === 'gantt' ? (
              <div className="tasks-rangenav">
                <CalendarDays size={14} />
                <span className="muted">包含无日期任务</span>
                <button className="btn-ghost sm" onClick={handleAutoFitRange}>自动伸缩范围</button>
                <div className="tasks-range-inputs">
                  <input type="date" value={filterStart} onChange={(e) => setFilterStart(e.target.value)} />
                  <span className="muted">至</span>
                  <input type="date" value={filterEnd} onChange={(e) => setFilterEnd(e.target.value)} />
                </div>
              </div>
            ) : null}

            <button className="btn-primary" onClick={() => setProjModal({ open: true, project: null })}>
              <Plus size={14} /> 项目
            </button>
          </div>
        </div>

        <div className="tasks-canvas">
          {view === 'calendar' && (
            <CalendarView
              tasks={visibleTasks}
              projects={projects}
              onTaskUpdate={updateTaskHandler}
              onSelectTask={setSelectedTask}
              onAddTask={addTask}
              onDuplicateTask={duplicateTaskHandler}
              date={currentDate}
              mode={calendarMode}
              selectedTaskId={selectedTaskId}
            />
          )}
          {view === 'gantt' && (
            <GanttView
              tasks={visibleTasks}
              projects={projects}
              onSelectTask={setSelectedTask}
              rangeStart={new Date(filterStart)}
              rangeEnd={new Date(filterEnd)}
              selectedTaskId={selectedTaskId}
            />
          )}
          {view === 'kanban' && (
            <KanbanView
              tasks={visibleTasks}
              projects={projects}
              onTaskUpdate={updateTaskHandler}
              onSelectTask={setSelectedTask}
              onToggleStatus={toggleStatus}
              selectedTaskId={selectedTaskId}
            />
          )}
        </div>
      </div>

      <RightPanel
        workspaceId={workspaceId}
        task={selectedTask}
        tasks={allTasks}
        projects={projects}
        onUpdateTask={updateTaskHandler}
        onAddTask={addTask}
        onDeleteTask={deleteTaskHandler}
        onAddSubtasks={addSubtasks}
        onSelectTask={setSelectedTask}
        onClose={() => setSelectedTask(null)}
      />

      {confirm?.open && (
        <ConfirmModal
          isOpen
          title={confirm.title}
          message={confirm.message}
          onConfirm={confirm.onConfirm}
          onCancel={() => setConfirm(null)}
        />
      )}

      {projModal.open && (
        <ProjectModal
          isOpen
          project={projModal.project}
          onClose={() => setProjModal({ open: false, project: null })}
          onSave={(name, color) => {
            if (projModal.project) updateProjectMut.mutate({ id: projModal.project.id, input: { name, color } });
            else createProjectMut.mutate({ name, color });
          }}
        />
      )}
    </div>
  );
}
