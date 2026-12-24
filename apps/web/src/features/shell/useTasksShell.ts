import { useCallback, useMemo, useRef, useState, type ComponentProps } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Workspace } from '../../types';
import { useToast } from '../../components/Toast';
import { useDialog } from '../../components/Dialog';
import {
  createProject, createTask, deleteProject, deleteTask, duplicateTask, listProjects, listTasks,
  updateProject, updateTask, type Project, type Task
} from '../tasks/api';
import { useTaskWorkbenchState } from '../tasks/useTaskWorkbenchState';
import type { CandidateBucket } from '../tasks/taskWorkbenchState';
import type { TasksSidebar } from '../tasks/components/TasksSidebar';

type TasksSidebarProps = ComponentProps<typeof TasksSidebar>;

export const TASK_PAGE_SIZE = 200;

/** Single source of truth for task query keys; every mutation invalidates these. */
export const taskQueryKeys = {
  all: (wsId?: string | null) => ['tasks-all', wsId ?? null] as const,
  projects: (wsId?: string | null) => ['tasks-projects', wsId ?? null] as const,
  task: (wsId: string | null | undefined, taskId: string) => ['tasks-task', wsId ?? null, taskId] as const
};

export function useTaskQueryInvalidation(workspaceId?: string | null) {
  const qc = useQueryClient();
  return useCallback(() => {
    if (!workspaceId) return;
    qc.invalidateQueries({ queryKey: taskQueryKeys.all(workspaceId) });
    qc.invalidateQueries({ queryKey: taskQueryKeys.projects(workspaceId) });
    // Calendar and review stats are separate server queries in TasksView;
    // without invalidating them a drag/resize only shows the new position
    // after a manual reload.
    qc.invalidateQueries({ queryKey: ['task-calendar', workspaceId] });
    qc.invalidateQueries({ queryKey: ['task-review-stats', workspaceId] });
  }, [qc, workspaceId]);
}

export function useTaskProjectsQuery(workspaceId?: string | null, enabled = true) {
  return useQuery({
    queryKey: taskQueryKeys.projects(workspaceId),
    enabled: !!workspaceId && enabled,
    queryFn: () => listProjects(workspaceId!)
  });
}

/** Offset-paginated task list shared by the shell sidebar and TasksView. */
export function useTasksInfinite(workspaceId?: string | null, enabled = true) {
  return useInfiniteQuery({
    queryKey: taskQueryKeys.all(workspaceId),
    enabled: !!workspaceId && enabled,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => listTasks(workspaceId!, { offset: pageParam, limit: TASK_PAGE_SIZE }),
    getNextPageParam: (last) => last.hasMore ? last.offset + last.limit : undefined
  });
}

/** All task/project mutations share one invalidation and error path. */
export function useTaskMutations(workspaceId?: string | null) {
  const invalidate = useTaskQueryInvalidation(workspaceId);
  const toast = useToast();
  const onError = (label: string) => (e: unknown) => toast.error(`${label}失败：${(e as Error).message}`);

  const createTaskMut = useMutation({
    mutationFn: (input: Partial<Task>) => createTask(workspaceId!, input),
    onSuccess: invalidate, onError: onError('创建')
  });
  const updateTaskMut = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<Task> }) => updateTask(workspaceId!, id, input),
    onSuccess: invalidate, onError: onError('更新')
  });
  const deleteTaskMut = useMutation({
    mutationFn: (id: string) => deleteTask(workspaceId!, id),
    onSuccess: invalidate, onError: onError('删除')
  });
  const duplicateMut = useMutation({
    mutationFn: ({ id, overrides }: { id: string; overrides: Partial<Task> }) => duplicateTask(workspaceId!, id, overrides),
    onSuccess: invalidate, onError: onError('复制')
  });
  const createProjectMut = useMutation({
    mutationFn: (input: Partial<Project>) => createProject(workspaceId!, input),
    onSuccess: invalidate, onError: onError('项目创建')
  });
  const updateProjectMut = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<Project> }) => updateProject(workspaceId!, id, input),
    onSuccess: invalidate, onError: onError('项目更新')
  });
  const deleteProjectMut = useMutation({
    mutationFn: (id: string) => deleteProject(workspaceId!, id),
    // The backend unsets project_id on related tasks; invalidate both lists so
    // the UI wording "相关任务将变为未分类" is reflected immediately.
    onSuccess: invalidate, onError: onError('项目删除')
  });

  return { createTaskMut, updateTaskMut, deleteTaskMut, duplicateMut, createProjectMut, updateProjectMut, deleteProjectMut, invalidate };
}

export interface TasksShellOptions {
  userId: string;
  workspace: Workspace | null;
  workspaces: Workspace[];
  /** `activeRoute === 'tasks'` — gates the shell-level task queries. */
  enabled: boolean;
}

/**
 * Shell-level task state, shared queries and sidebar CRUD. Every hook lives
 * here so callers must invoke it unconditionally, before any early return.
 * Query keys and mutations are the same ones TasksView uses.
 */
export function useTasksShell({ userId, workspace, workspaces, enabled }: TasksShellOptions) {
  const dialog = useDialog();
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const tasksWs = workspace ?? workspaces[0] ?? null;
  const wsId = tasksWs?.id;

  const allTasksQ = useTasksInfinite(wsId, enabled);
  const projectsQ = useTaskProjectsQuery(wsId, enabled);
  const sidebarTasks = useMemo(() => allTasksQ.data?.pages.flatMap((p) => p.tasks) ?? [], [allTasksQ.data]);
  const sidebarProjects = projectsQ.data?.projects ?? [];

  const { state: workbenchState, update: updateWorkbench } = useTaskWorkbenchState(
    userId,
    wsId,
    projectsQ.isSuccess ? sidebarProjects : null,
    projectsQ.isSuccess
  );

  const mutations = useTaskMutations(wsId);
  // Mutation objects change identity on every status transition. Keeping the
  // latest one in a ref makes all sidebar callbacks stable across mutations.
  const mutationsRef = useRef(mutations);
  mutationsRef.current = mutations;
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;

  const clearSelectedTask = useCallback(() => setSelectedTask(null), []);
  const onSelectTask = useCallback((task: Task | null) => setSelectedTask(task), []);
  const selectedTaskId = selectedTask?.id ?? null;

  const onProjectChange = useCallback((projectId: string | null) => {
    setSelectedTask(null);
    updateWorkbench({ projectId });
  }, [updateWorkbench]);
  const onCandidateBucketChange = useCallback((bucket: CandidateBucket) => {
    updateWorkbench({ candidateBucket: bucket });
  }, [updateWorkbench]);

  const sidebarAddTask = useCallback((title: string) => {
    // Quick capture always creates an inbox task in the current valid project;
    // candidate filters never change the new task's status.
    const candidate = workbenchState.projectId;
    const projectId = candidate && sidebarProjects.some((p) => p.id === candidate) ? candidate : null;
    mutationsRef.current.createTaskMut.mutate({ title, status: 'inbox', projectId });
  }, [workbenchState.projectId, sidebarProjects]);

  const sidebarToggleStatus = useCallback((task: Task) => {
    const done = task.status === 'done';
    mutationsRef.current.updateTaskMut.mutate({
      id: task.id,
      input: done
        ? { status: 'inbox', progress: 0, completedAt: null }
        : { status: 'done', progress: 100, completedAt: new Date().toISOString() }
    });
  }, []);

  const onAddProject = useCallback((name: string, color: string) => {
    mutationsRef.current.createProjectMut.mutate({ name, color });
  }, []);
  const onUpdateProject = useCallback((id: string, updates: Partial<Project>) => {
    mutationsRef.current.updateProjectMut.mutate({ id, input: updates });
  }, []);
  const onDeleteProject = useCallback((project: Project) => {
    void (async () => {
      const ok = await dialogRef.current.confirm({
        title: `删除项目「${project.name}」？`,
        message: '相关任务将变为未分类。',
        confirmText: '删除',
        danger: true
      });
      if (ok) mutationsRef.current.deleteProjectMut.mutate(project.id);
    })();
  }, []);

  const sidebarProps = useMemo<TasksSidebarProps>(() => ({
    tasks: sidebarTasks,
    projects: sidebarProjects,
    state: workbenchState,
    onProjectChange,
    onCandidateBucketChange,
    onAddTask: sidebarAddTask,
    onSelectTask,
    onToggleStatus: sidebarToggleStatus,
    onAddProject,
    onUpdateProject,
    onDeleteProject,
    selectedTaskId
  }), [
    sidebarTasks, sidebarProjects, workbenchState, onProjectChange, onCandidateBucketChange,
    sidebarAddTask, onSelectTask, sidebarToggleStatus, onAddProject, onUpdateProject,
    onDeleteProject, selectedTaskId
  ]);

  return {
    tasksWs,
    selectedTask,
    onSelectTask,
    clearSelectedTask,
    workbenchState,
    updateWorkbench,
    sidebarProps
  };
}
