import { useCallback, useMemo, useState, type ComponentProps } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Workspace } from '../../types';
import { useToast } from '../../components/Toast';
import { useDialog } from '../../components/Dialog';
import {
  createProject, createTask, deleteProject, listProjects, listTasks,
  updateProject, updateTask, type Project, type Task
} from '../tasks/api';
import { useTaskWorkbenchState } from '../tasks/useTaskWorkbenchState';
import type { CandidateBucket } from '../tasks/taskWorkbenchState';
import type { TasksSidebar } from '../tasks/components/TasksSidebar';

type TasksSidebarProps = ComponentProps<typeof TasksSidebar>;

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
 * Query keys are intentionally identical to TasksView's for dedupe.
 */
export function useTasksShell({ userId, workspace, workspaces, enabled }: TasksShellOptions) {
  const qc = useQueryClient();
  const toast = useToast();
  const dialog = useDialog();

  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const tasksWs = workspace ?? workspaces[0] ?? null;
  const wsId = tasksWs?.id;

  const sidebarTasksQ = useQuery({
    queryKey: ['tasks-all', wsId],
    enabled: !!tasksWs && enabled,
    queryFn: () => listTasks(tasksWs!.id, {})
  });
  const sidebarProjectsQ = useQuery({
    queryKey: ['tasks-projects', wsId],
    enabled: !!tasksWs && enabled,
    queryFn: () => listProjects(tasksWs!.id)
  });
  const sidebarTasks = sidebarTasksQ.data?.tasks ?? [];
  const sidebarProjects = sidebarProjectsQ.data?.projects ?? [];

  const { state: workbenchState, update: updateWorkbench } = useTaskWorkbenchState(
    userId,
    wsId,
    sidebarProjectsQ.isSuccess ? sidebarProjects : null,
    sidebarProjectsQ.isSuccess
  );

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

  const invalidateSidebar = useCallback(() => {
    if (!wsId) return;
    qc.invalidateQueries({ queryKey: ['tasks-all', wsId] });
    qc.invalidateQueries({ queryKey: ['tasks-projects', wsId] });
  }, [qc, wsId]);

  const sidebarCreateTask = useMutation({
    mutationFn: (input: Partial<Task>) => createTask(tasksWs!.id, input),
    onSuccess: invalidateSidebar,
    onError: (e) => toast.error(`创建失败：${(e as Error).message}`)
  });
  const sidebarUpdateTask = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<Task> }) => updateTask(tasksWs!.id, id, input),
    onSuccess: invalidateSidebar,
    onError: (e) => toast.error(`更新失败：${(e as Error).message}`)
  });
  const sidebarCreateProject = useMutation({
    mutationFn: (input: Partial<Project>) => createProject(tasksWs!.id, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tasks-projects', wsId] }),
    onError: (e) => toast.error(`项目创建失败：${(e as Error).message}`)
  });
  const sidebarUpdateProject = useMutation({
    mutationFn: ({ id, input }: { id: string; input: Partial<Project> }) => updateProject(tasksWs!.id, id, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tasks-projects', wsId] }),
    onError: (e) => toast.error(`项目更新失败：${(e as Error).message}`)
  });
  const sidebarDeleteProjectMut = useMutation({
    mutationFn: (id: string) => deleteProject(tasksWs!.id, id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tasks-projects', wsId] }),
    onError: (e) => toast.error(`项目删除失败：${(e as Error).message}`)
  });

  const sidebarAddTask = useCallback((title: string) => {
    // Quick capture always creates an inbox task in the current valid project;
    // candidate filters never change the new task's status.
    const candidate = workbenchState.projectId;
    const projectId = candidate && sidebarProjects.some((p) => p.id === candidate) ? candidate : null;
    sidebarCreateTask.mutate({ title, status: 'inbox', projectId });
  }, [sidebarCreateTask, workbenchState.projectId, sidebarProjects]);

  const sidebarToggleStatus = useCallback((task: Task) => {
    const done = task.status === 'done';
    sidebarUpdateTask.mutate({
      id: task.id,
      input: done
        ? { status: 'inbox', progress: 0, completedAt: null }
        : { status: 'done', progress: 100, completedAt: new Date().toISOString() }
    });
  }, [sidebarUpdateTask]);

  const sidebarDeleteProjectHandler = useCallback(async (project: Project) => {
    const ok = await dialog.confirm({
      title: `删除项目「${project.name}」？`,
      message: '相关任务将变为未分类。',
      confirmText: '删除',
      danger: true
    });
    if (ok) sidebarDeleteProjectMut.mutate(project.id);
  }, [dialog, sidebarDeleteProjectMut]);

  const sidebarProps = useMemo<TasksSidebarProps>(() => ({
    tasks: sidebarTasks,
    projects: sidebarProjects,
    state: workbenchState,
    onProjectChange,
    onCandidateBucketChange,
    onAddTask: sidebarAddTask,
    onSelectTask,
    onToggleStatus: sidebarToggleStatus,
    onAddProject: (name, color) => sidebarCreateProject.mutate({ name, color }),
    onUpdateProject: (id, updates) => sidebarUpdateProject.mutate({ id, input: updates }),
    onDeleteProject: (project) => { void sidebarDeleteProjectHandler(project); },
    selectedTaskId
  }), [
    sidebarTasks, sidebarProjects, workbenchState, onProjectChange, onCandidateBucketChange,
    sidebarAddTask, onSelectTask, sidebarToggleStatus, sidebarCreateProject,
    sidebarUpdateProject, sidebarDeleteProjectHandler, selectedTaskId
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
