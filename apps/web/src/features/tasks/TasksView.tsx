import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Calendar as CalendarIcon, BarChart2 as GanttIcon, Columns as KanbanIcon,
  ChevronLeft, ChevronRight, CalendarDays, Plus, X
} from 'lucide-react';
import type { Workspace } from '../../types';
import { useToast } from '../../components/Toast';
import { useSlidingPill } from '../../hooks/useSlidingPill';
import {
  listProjects, createProject, updateProject,
  listTasks, createTask, updateTask, deleteTask, duplicateTask,
  type Task, type Project,
  type ViewMode
} from './api';
import { isTodayTask, selectCalendarTasks, selectCandidates, tasksInProject } from './taskSelectors';
import type { TaskWorkbenchState, CalendarMode } from './taskWorkbenchState';
import { RightPanel } from './components/RightPanel';
import { KanbanView } from './components/KanbanView';
import { CalendarView } from './components/CalendarView';
import { GanttView } from './components/GanttView';
import { ConfirmModal } from './components/ConfirmModal';
import { ProjectModal } from './components/ProjectModal';
import { addDays, addMonths, format, startOfDay, endOfDay, startOfWeek, startOfMonth, endOfMonth } from './dateUtils';

// Static, render-independent constants — hoisted so they are built once
// instead of on every render.
const NAV_ITEMS: { id: ViewMode; label: string; icon: typeof CalendarIcon }[] = [
  { id: 'calendar', label: '日历', icon: CalendarIcon },
  { id: 'gantt', label: '甘特图', icon: GanttIcon },
  { id: 'kanban', label: '看板', icon: KanbanIcon }
];

function parseLocalDate(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y!, m! - 1, d!);
}

function taskInScope(task: Task, state: TaskWorkbenchState, now: Date): boolean {
  if (state.projectId !== null && task.projectId !== state.projectId) return false;
  if (state.view === 'calendar') {
    if (!dateOverlapsScope(task, calendarRangeStart(state), calendarRangeEnd(state))) return false;
  } else if (state.view === 'gantt') {
    if (!dateOverlapsScope(task, state.rangeStart, state.rangeEnd)) return false;
  } else if (state.todayOnly && !isTodayTask(task, now)) {
    return false;
  }
  return true;
}

function calendarRangeStart(state: TaskWorkbenchState): string {
  const date = parseLocalDate(state.calendarDate);
  if (state.calendarMode === 'month') return format(startOfMonth(date), 'yyyy-MM-dd');
  if (state.calendarMode === 'week') return format(startOfWeek(date), 'yyyy-MM-dd');
  return state.calendarDate;
}

function calendarRangeEnd(state: TaskWorkbenchState): string {
  const date = parseLocalDate(state.calendarDate);
  if (state.calendarMode === 'month') return format(endOfMonth(date), 'yyyy-MM-dd');
  if (state.calendarMode === 'week') return format(addDays(startOfWeek(date), 6), 'yyyy-MM-dd');
  return state.calendarDate;
}

function dateOverlapsScope(task: Task, startKey: string, endKey: string): boolean {
  if (!task.startDate) return false;
  const start = startOfDay(parseLocalDate(startKey)).getTime();
  const end = endOfDay(parseLocalDate(endKey)).getTime();
  const taskStart = new Date(task.startDate).getTime();
  const taskEnd = task.endDate ? new Date(task.endDate).getTime() : taskStart;
  return Number.isFinite(taskStart) && taskStart <= end && taskEnd >= start;
}

export function TasksView({ workspace, state, onStateChange, selectedTask, onSelectTask }: {
  workspace: Workspace;
  state: TaskWorkbenchState;
  onStateChange: (patch: Partial<TaskWorkbenchState>) => void;
  selectedTask: Task | null;
  onSelectTask: (t: Task | null) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const workspaceId = workspace.id;
  const setSelectedTask = onSelectTask;
  const openedFromUrlRef = useRef<string | null>(null);

  const view = state.view;
  const viewPill = useSlidingPill(view);
  const [reviewOpen, setReviewOpen] = useState(false);
  // Date baseline for "今日关注" — refreshed on midnight / window focus, not
  // every second, and fully cleaned up on unmount.
  const [focusNow, setFocusNow] = useState(() => new Date());
  useEffect(() => {
    if (!state.todayOnly) return;
    const refresh = () => setFocusNow(new Date());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [state.todayOnly]);
  const currentDate = useMemo(() => parseLocalDate(state.calendarDate), [state.calendarDate]);
  const calendarMode = state.calendarMode;
  const filterStart = state.rangeStart;
  const filterEnd = state.rangeEnd;
  const [confirm, setConfirm] = useState<{ open: boolean; title: string; message: string; onConfirm: () => void } | null>(null);
  const [projModal, setProjModal] = useState<{ open: boolean; project: Project | null }>({ open: false, project: null });
  // T07: deep-link scope conflict explanation. Null means no notice.
  const [scopeNotice, setScopeNotice] = useState<'out-of-scope' | 'not-found' | null>(null);

  const projectsQ = useQuery({ queryKey: ['tasks-projects', workspaceId], queryFn: () => listProjects(workspaceId) });
  const projects = projectsQ.data?.projects ?? [];

  // All tasks are loaded once; every view derives its own scope from them.
  const allTasksQ = useQuery({
    queryKey: ['tasks-all', workspaceId],
    queryFn: () => listTasks(workspaceId, {})
  });
  const allTasks = allTasksQ.data?.tasks ?? [];

  const projectScoped = useMemo(
    () => tasksInProject(allTasks, state.projectId),
    [allTasks, state.projectId]
  );

  // Calendar events only respect project scope. Status buckets (inbox/next/today)
  // must not hide tasks that have already been scheduled — an inbox task dragged
  // into a week stays visible on the calendar even if the sidebar stops listing it.
  const calendarTasks = useMemo(() => {
    const placed = selectCalendarTasks(allTasks, state.projectId);
    return state.showCompleted ? placed : placed.filter((t) => t.status !== 'done');
  }, [allTasks, state.projectId, state.showCompleted]);
  const calendarLookupTasks = projectScoped;
  const candidateCount = useMemo(
    () => selectCandidates(allTasks, state.projectId, state.candidateBucket).length,
    [allTasks, state.projectId, state.candidateBucket]
  );

  // Kanban shows the full project scope (all columns). "今日关注" narrows the
  // set but never reshuffles the status columns. Gantt/calendar keep their own
  // date scope and are unaffected by todayOnly.
  const visibleTasks = useMemo(() => {
    if (view === 'kanban') {
      return state.todayOnly ? projectScoped.filter((t) => isTodayTask(t, focusNow)) : projectScoped;
    }
    if (view === 'gantt' && !state.showCompleted) {
      return projectScoped.filter((t) => t.status !== 'done');
    }
    return projectScoped;
  }, [view, state.todayOnly, state.showCompleted, projectScoped, focusNow]);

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
            action: { label: '查看任务', onClick: () => setSelectedTask(before) },
            duration: 8000
          });
        }
      }
    });
  }, [updateTaskMut, allTasks, toast, setSelectedTask]);

  const addTask = useCallback((title: string, overrides: Partial<Task> = {}) => {
    // Quick capture never borrows a candidate filter to decide status.
    const candidate = state.projectId;
    const projectId = candidate && projects.some((p) => p.id === candidate) ? candidate : null;
    createTaskMut.mutate({ title, status: 'inbox', projectId, ...overrides });
  }, [createTaskMut, state.projectId, projects]);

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
            action: { label: '查看任务', onClick: () => setSelectedTask(task) },
            duration: 8000
          });
        }
      }
    });
  }, [updateTaskMut, toast, setSelectedTask]);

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
    // Only the current project's range counts, and completed events are kept.
    const scheduled = selectCalendarTasks(allTasks, state.projectId);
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
    onStateChange({ rangeStart: format(min, 'yyyy-MM-dd'), rangeEnd: format(max, 'yyyy-MM-dd') });
  }, [allTasks, state.projectId, onStateChange]);

  const selectedTaskId = selectedTask?.id ?? null;

  // Keep selected task in sync with the latest server data.
  useEffect(() => {
    if (!selectedTask) return;
    const fresh = allTasks.find((t) => t.id === selectedTask.id);
    if (fresh && fresh !== selectedTask) setSelectedTask(fresh);
  }, [allTasks, selectedTask]);

  // A manual task selection supersedes any stale deep-link notice, but the
  // deep-link effect itself must not be wiped by this cleanup.
  const skipNoticeClearRef = useRef(false);

  // Deep link from the global palette / notes: /tasks?taskId=<id>. Always
  // resolve from the full workspace task set (never the filtered array), then
  // explain if the task is outside the currently displayed scope.
  const urlTaskId = new URLSearchParams(location.search).get('taskId');
  useEffect(() => {
    if (!urlTaskId || allTasksQ.isLoading) return;
    const marker = `${location.key}:${urlTaskId}`;
    if (openedFromUrlRef.current === marker) return;
    openedFromUrlRef.current = marker;
    skipNoticeClearRef.current = true;
    // Resolve from the complete set, not from visibleTasks/projectScoped.
    const hit = allTasks.find((t) => t.id === urlTaskId);
    if (hit) {
      setSelectedTask(hit);
      setScopeNotice(taskInScope(hit, state, focusNow) ? null : 'out-of-scope');
    } else {
      setSelectedTask(null);
      setScopeNotice('not-found');
    }
    // Remove the param without closing the detail panel.
    const params = new URLSearchParams(location.search);
    params.delete('taskId');
    const search = params.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : '' }, { replace: true });
  }, [urlTaskId, allTasksQ.isLoading, allTasks, location.key, location.pathname, location.search, navigate, setSelectedTask, state, focusNow]);

  useEffect(() => {
    if (skipNoticeClearRef.current) { skipNoticeClearRef.current = false; return; }
    setScopeNotice(null);
  }, [selectedTask?.id]);

  const revealSelectedTask = useCallback(() => {
    const task = selectedTask;
    if (!task) return;
    const patch: Partial<TaskWorkbenchState> = { projectId: task.projectId, todayOnly: false };
    if (state.view === 'calendar' && task.startDate) {
      patch.calendarDate = format(new Date(task.startDate), 'yyyy-MM-dd');
    }
    if (state.view === 'gantt' && task.startDate) {
      const s = format(new Date(task.startDate), 'yyyy-MM-dd');
      patch.rangeStart = s;
      patch.rangeEnd = task.endDate
        ? format(new Date(task.endDate), 'yyyy-MM-dd')
        : s;
    }
    onStateChange(patch);
    setScopeNotice(null);
  }, [selectedTask, state.view, onStateChange]);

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
        {scopeNotice === 'out-of-scope' && selectedTask && (
          <div className="tasks-scope-notice">
            <span>该任务不在当前显示范围</span>
            <button className="btn-ghost sm" onClick={revealSelectedTask}>显示此任务</button>
            <button className="icon-btn" title="关闭提示" onClick={() => setScopeNotice(null)}><X size={14} /></button>
          </div>
        )}
        {scopeNotice === 'not-found' && (
          <div className="tasks-scope-notice is-error">
            <span>任务不存在或当前无权访问</span>
            <button className="icon-btn" title="关闭提示" onClick={() => setScopeNotice(null)}><X size={14} /></button>
          </div>
        )}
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
              <button key={id} className={view === id ? 'active' : ''} onClick={() => onStateChange({ view: id })}>
                <Icon size={14} /> {label}
              </button>
            ))}
          </div>

          <div className="tasks-filter-chip">
            <span className="tasks-filter-chip-dot" style={{ background: state.projectId ? projects.find((p) => p.id === state.projectId)?.color : undefined }} />
            {state.projectId ? (projects.find((p) => p.id === state.projectId)?.name ?? '已选项目') : '全部项目'}
            {state.projectId && (
              <button className="tasks-filter-chip-clear" title="清除项目筛选" onClick={() => onStateChange({ projectId: null })}>
                <X size={13} /> 清除
              </button>
            )}
          </div>

          <div className="tasks-toolbar-right">
            {view === 'kanban' && (
              <label className="tasks-toggle">
                <input
                  type="checkbox"
                  checked={state.todayOnly}
                  onChange={(e) => onStateChange({ todayOnly: e.target.checked })}
                />
                仅看今日关注
                {state.todayOnly && (
                  <button className="tasks-toggle-clear" onClick={() => onStateChange({ todayOnly: false })}>清除</button>
                )}
              </label>
            )}
            {(view === 'calendar' || view === 'gantt') && (
              <label className="tasks-toggle">
                <input
                  type="checkbox"
                  checked={state.showCompleted}
                  onChange={(e) => onStateChange({ showCompleted: e.target.checked })}
                />
                显示已完成
              </label>
            )}
            <button className={`ghost sm${reviewOpen ? ' is-active' : ''}`} onClick={() => setReviewOpen((v) => !v)}>周回顾</button>
            {view === 'calendar' ? (
              <div className="tasks-calnav">
                <button className="icon-btn" onClick={() => onStateChange({ calendarDate: format(calendarMode === 'month' ? addMonths(currentDate, -1) : addDays(currentDate, calendarMode === 'week' ? -7 : -1), 'yyyy-MM-dd') })}>
                  <ChevronLeft size={18} />
                </button>
                <span className="tasks-calnav-label">
                  {format(currentDate, calendarMode === 'month' ? 'yyyy年 MM月' : 'yyyy年 MM月 dd日')}
                </span>
                <button className="icon-btn" onClick={() => onStateChange({ calendarDate: format(calendarMode === 'month' ? addMonths(currentDate, 1) : addDays(currentDate, calendarMode === 'week' ? 7 : 1), 'yyyy-MM-dd') })}>
                  <ChevronRight size={18} />
                </button>
                <div className="tasks-mode-switch">
                  {(['day', 'week', 'month'] as CalendarMode[]).map((m) => (
                    <button key={m} className={calendarMode === m ? 'active' : ''} onClick={() => onStateChange({ calendarMode: m })}>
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
                  <input type="date" value={filterStart} onChange={(e) => onStateChange({ rangeStart: e.target.value })} />
                  <span className="muted">至</span>
                  <input type="date" value={filterEnd} onChange={(e) => onStateChange({ rangeEnd: e.target.value })} />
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
              tasks={calendarTasks}
              lookupTasks={calendarLookupTasks}
              candidateCount={candidateCount}
              workspaceId={workspaceId}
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
