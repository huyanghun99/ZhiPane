import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import type { Editor } from '@tiptap/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ExternalLink, Link2, Plus, Unlink } from 'lucide-react';
import { api, ApiError } from '../api';
import { useToast } from '../components/Toast';
import {
  createTaskFromBlock, listPageTasks, updateTask, type Task
} from '../features/tasks/api';
import { urls } from '../nav';
import type { PageDetail } from '../types';
import {
  createSourceBlockId, findDuplicateSourceIds, findTaskItemBySourceId, getSourceBlockId
} from './taskItemSource';
import type { PMNode } from './prosemirror';

/** Context is attached to the editor instance, never read from module state. */
export interface TaskSourceEditorContext {
  workspaceId?: string;
  spaceId?: string;
  pageId?: string | null;
}

export type TaskSourceEditor = Editor & {
  taskSourceContext?: TaskSourceEditorContext;
  taskSourceEnsureSaved?: (sourceBlockId: string) => Promise<PageDetail>;
};

export function LinkedTaskItemView(props: NodeViewProps) {
  const { node, editor, updateAttributes } = props;
  const sourceBlockId = getSourceBlockId(node.toJSON() as PMNode);
  const context = (editor as TaskSourceEditor).taskSourceContext;
  const canQuery = !!sourceBlockId && !!context?.workspaceId && !!context?.pageId;

  // All todo rows on one page share the same query key: no per-row requests.
  const tasksQ = useQuery({
    queryKey: ['page-tasks', context?.workspaceId, context?.pageId],
    queryFn: () => listPageTasks(context!.workspaceId!, context!.pageId!),
    enabled: canQuery
  });
  const link = sourceBlockId ? tasksQ.data?.tasks.find((t) => t.sourceBlockId === sourceBlockId) : undefined;
  const resolving = canQuery && (tasksQ.isLoading || tasksQ.isError);

  const status = link?.taskDeleted
    ? 'deleted'
    : link?.status === 'cancelled'
      ? 'cancelled'
      : link?.status === 'done'
        ? 'done'
        : link
          ? 'linked'
          : 'none';
  const statusLabel = status === 'deleted' ? '任务已删除'
    : status === 'cancelled' ? '已取消'
      : status === 'done' ? '已完成'
        : status === 'linked' ? '已关联'
          : '';
  const checked = link ? status === 'done' : node.attrs.checked === true;

  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [updating, setUpdating] = useState(false);
  const [deadAnchor, setDeadAnchor] = useState(false);
  const toggleTask = useMutation({
    mutationFn: async ({ taskId, done }: { taskId: string; done: boolean }) => {
      let patch: Partial<Task> = done
        ? { status: 'done', progress: 100, completedAt: new Date().toISOString() }
        : { status: 'inbox', progress: 0, completedAt: null };
      if (!done) {
        // Reopening keeps scheduled tasks on the calendar. Read the start from
        // the shared task cache (or a single detail fetch) — never from the
        // note body, which does not carry task fields.
        const cached = qc.getQueryData<{ tasks: Task[] }>(['tasks-all', context?.workspaceId])
          ?.tasks.find((t) => t.id === taskId);
        let startDate = cached?.startDate ?? null;
        if (!cached && context?.workspaceId) {
          try {
            const full = await api<{ task: Task }>(`/api/tasks/${taskId}?workspaceId=${context.workspaceId}`);
            startDate = full.task.startDate ?? null;
          } catch {
            startDate = null;
          }
        }
        if (startDate) patch = { ...patch, status: 'scheduled' };
      }
      return updateTask(context!.workspaceId!, taskId, patch);
    },
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['page-tasks', context?.workspaceId, context?.pageId] }),
        qc.invalidateQueries({ queryKey: ['tasks-all', context?.workspaceId] })
      ]);
    },
    onError: (err: Error) => toast.error(`更新任务失败：${err.message}`),
    onSettled: () => setUpdating(false)
  });

  const canToggleTask = !!link && !link.taskDeleted && link.status !== 'cancelled' && editor.isEditable && canQuery;
  const busy = updating || toggleTask.isPending;
  const locked = resolving || !editor.isEditable || busy || (!!link && !canToggleTask);
  const onCheckboxChange = () => {
    if (updating || toggleTask.isPending || !editor.isEditable) return;
    if (!link) {
      // No anchor (or a retryable anchor with no link) is a plain local todo.
      updateAttributes({ checked: !checked });
      return;
    }
    if (!canToggleTask) return;
    setUpdating(true);
    toggleTask.mutate({ taskId: link.taskId, done: status !== 'done' });
  };

  const sourceEditor = editor as TaskSourceEditor;
  const includeTask = useMutation({
    mutationFn: async (anchor: string) => {
      if (!sourceEditor.taskSourceEnsureSaved || !context?.pageId) throw new Error('笔记尚未就绪');
      // Wait for the anchor itself to be persisted before asking the server to
      // read it. Identity is the UUID, never an array index or PM position.
      const saved = await sourceEditor.taskSourceEnsureSaved(anchor);
      if (!findTaskItemBySourceId(editor.getJSON() as PMNode, anchor)) {
        throw new Error('本地待办已不存在');
      }
      if (!findTaskItemBySourceId(saved.contentJson as PMNode, anchor)) {
        throw new Error('保存后的正文不包含该待办');
      }
      return createTaskFromBlock(context.pageId, { sourceBlockId: anchor, contentVersion: saved.contentVersion });
    },
    onSuccess: async () => {
      setDeadAnchor(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['page-tasks', context?.workspaceId, context?.pageId] }),
        qc.invalidateQueries({ queryKey: ['tasks-all', context?.workspaceId] })
      ]);
    },
    onError: (err: unknown, anchor: string) => {
      if (err instanceof ApiError && err.status === 410) {
        setDeadAnchor(true);
        toast.error('原任务已删除，可解除引用后重新纳入');
      } else if (err instanceof ApiError && err.status === 409) {
        toast.error('页面已更新，请保存后重试');
      } else {
        toast.error(`纳入任务失败：${(err as Error)?.message ?? '未知错误'}`);
      }
      // Keep the anchor on failure so a retry resolves to the same task.
      void anchor;
    },
    onSettled: () => setUpdating(false)
  });

  const include = () => {
    if (updating || includeTask.isPending || !editor.isEditable || !context?.pageId || resolving) return;
    const anchor = sourceBlockId ?? createSourceBlockId();
    if (findDuplicateSourceIds(editor.getJSON() as PMNode).includes(anchor)) {
      toast.error('该锚点在本页出现多次，请重新建立这条待办的身份');
      return;
    }
    if (!sourceBlockId) updateAttributes({ sourceBlockId: anchor });
    setUpdating(true);
    includeTask.mutate(anchor);
  };

  const detach = () => {
    updateAttributes({ sourceBlockId: null });
    setDeadAnchor(false);
  };

  return (
    <NodeViewWrapper
      as="li"
      className={`ml-task-item${props.selected ? ' ml-task-item-selected' : ''}${link ? ' ml-task-linked' : ''}`}
      data-type="taskItem"
      data-source-block-id={sourceBlockId ?? undefined}
      data-checked={checked ? 'true' : 'false'}
    >
      <label className="ml-task-check" contentEditable={false}>
        <input
          type="checkbox"
          checked={checked}
          disabled={locked}
          title={busy ? '正在更新任务…' : locked ? (statusLabel || '关联状态未知，暂不可修改') : '标记完成'}
          onMouseDown={(e) => e.preventDefault()}
          onChange={onCheckboxChange}
        />
      </label>
      <NodeViewContent as="div" className="ml-task-content" />
      {statusLabel && (
        <span
          className={`ml-task-status ml-task-status-${status}`}
          contentEditable={false}
          title={status === 'deleted' ? '来源任务已删除，正文待办仍保留' : statusLabel}
        >
          {status === 'done' ? <Check size={12} /> : <Link2 size={12} />}
          {statusLabel}
        </span>
      )}
      {link && !link.taskDeleted && (
        <button
          type="button"
          className="ml-task-action ml-task-open"
          contentEditable={false}
          title="在任务工作台打开"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => navigate(`${urls.tasks()}?taskId=${link.taskId}`)}
        >
          <ExternalLink size={12} /> 打开任务
        </button>
      )}
      {(deadAnchor || link?.taskDeleted) && editor.isEditable ? (
        <button
          type="button"
          className="ml-task-action ml-task-detach"
          contentEditable={false}
          title="只清除正文的来源锚点，不删除任务"
          onMouseDown={(e) => e.preventDefault()}
          onClick={detach}
        >
          <Unlink size={12} /> 解除引用，保留待办
        </button>
      ) : !link && !deadAnchor && editor.isEditable && canQuery ? (
        <button
          type="button"
          className="ml-task-action ml-task-include"
          contentEditable={false}
          title="保存当前正文并纳入任务管理"
          disabled={updating || includeTask.isPending || resolving}
          onMouseDown={(e) => e.preventDefault()}
          onClick={include}
        >
          <Plus size={12} /> {sourceBlockId ? '重试纳入' : '纳入任务管理'}
        </button>
      ) : null}
    </NodeViewWrapper>
  );
}
