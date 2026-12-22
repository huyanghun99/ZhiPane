import { Fragment, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Sparkles, Clock, Bot, Calendar, PlusCircle, Repeat, History,
  Briefcase, ExternalLink, Trash2, ArrowRight, Flag, Link2, FileText, X
} from 'lucide-react';
import type { Task, Project, TaskStatus, TaskPriority, RecurrenceUnit, TaskPageRelation } from '../api';
import {
  GTD_COLUMNS, PRIORITY_META, aiBreakdown, aiPrioritize,
  listTaskLinks, linkTaskPage, unlinkTaskPage
} from '../api';
import { api, post, listSpaces } from '../../../api';
import { useToast } from '../../../components/Toast';
import { urls } from '../../../nav';
import { setBlockScroll } from '../../../editor/scrollTo';
import type { Space } from '../../../types';
import { addDays, format } from '../dateUtils';

interface RightPanelProps {
  workspaceId: string;
  task: Task | null;
  tasks: Task[];
  projects: Project[];
  onUpdateTask: (id: string, updates: Partial<Task>) => void;
  onAddTask: (title: string, overrides: Partial<Task>) => void;
  onDeleteTask: (id: string) => void;
  onAddSubtasks: (tasks: Partial<Task>[]) => void;
  onSelectTask: (task: Task | null) => void;
  onClose?: () => void;
}

const URL_RE = /(https?:\/\/[^\s]+)/g;

const RELATION_GROUPS: { key: TaskPageRelation; label: string }[] = [
  { key: 'source', label: '来源' },
  { key: 'reference', label: '参考' },
  { key: 'output', label: '成果' }
];

type PageGroup = { spaceId: string; spaceName: string; pages: { id: string; title: string }[] };
type CreateKind = 'link' | 'output';
type FailedLink = { pageId: string; title: string; relation: TaskPageRelation };

/**
 * Multi-select task ↔ note links. Note creation always resolves an explicit
 * target space: task space first, then the workspace's remembered space, and
 * otherwise asks the user instead of silently using the first space.
 */
function TaskLinks({ workspaceId, taskId, spaceId: taskSpaceId, taskTitle, taskNotes }: {
  workspaceId: string; taskId: string; spaceId: string | null; taskTitle: string; taskNotes: string | null;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [relation, setRelation] = useState<TaskPageRelation>('reference');
  const [pageQuery, setPageQuery] = useState('');
  const [pendingCreate, setPendingCreate] = useState<CreateKind | null>(null);
  const [failedLink, setFailedLink] = useState<FailedLink | null>(null);
  const [lastCreated, setLastCreated] = useState<{ pageId: string; title: string } | null>(null);

  const linksQ = useQuery({
    queryKey: ['task-links', workspaceId, taskId],
    queryFn: () => listTaskLinks(workspaceId, taskId)
  });
  const links = linksQ.data?.links ?? [];

  const spacesQ = useQuery<{ spaces: Space[] }>({
    queryKey: ['task-note-spaces', workspaceId],
    queryFn: () => listSpaces(workspaceId)
  });
  const validSpaces = useMemo(
    () => (spacesQ.data?.spaces ?? []).filter((s: Space) => s.lifecycleStatus !== 'archived'),
    [spacesQ.data]
  );
  const memoryKey = `zhipane:task-note-space:${workspaceId}`;
  const rememberedSpaceId = (() => {
    try { return localStorage.getItem(memoryKey); } catch { return null; }
  })();
  const explicitSpaceId = taskSpaceId && validSpaces.some((s) => s.id === taskSpaceId)
    ? taskSpaceId
    : rememberedSpaceId && validSpaces.some((s) => s.id === rememberedSpaceId)
      ? rememberedSpaceId
      : null;
  const rememberSpace = (spaceId: string) => {
    try { localStorage.setItem(memoryKey, spaceId); } catch { /* storage disabled */ }
  };

  const pagesQ = useQuery<PageGroup[]>({
    queryKey: ['workspace-page-groups', workspaceId],
    enabled: pickerOpen,
    queryFn: () => Promise.all(validSpaces.map(async (s) => {
      const { pages } = await api<{ pages: { id: string; title: string }[] }>(`/api/pages?spaceId=${s.id}`);
      return { spaceId: s.id, spaceName: s.name, pages };
    }))
  });
  const groups = pagesQ.data ?? [];

  const q = pageQuery.trim().toLowerCase();
  const candidates = useMemo(() => {
    const all = groups.flatMap((g) => g.pages.map((p) => ({ ...p, spaceName: g.spaceName })));
    return (q ? all.filter((p) => p.title.toLowerCase().includes(q)) : all).slice(0, 30);
  }, [groups, q]);
  const hasExactMatch = groups.some((g) => g.pages.some((p) => p.title.trim().toLowerCase() === q));

  const invalidate = useCallback(() => {
    qc.invalidateQueries({ queryKey: ['task-links', workspaceId, taskId] });
    qc.invalidateQueries({ queryKey: ['page-tasks'] });
    qc.invalidateQueries({ queryKey: ['tasks-all', workspaceId] });
    qc.invalidateQueries({ queryKey: ['page-tree', workspaceId] });
    qc.invalidateQueries({ queryKey: ['workspace-page-groups', workspaceId] });
    qc.invalidateQueries({ queryKey: ['task-note-spaces', workspaceId] });
  }, [qc, workspaceId, taskId]);

  const addMut = useMutation({
    mutationFn: ({ pageId: pid, relationType }: { pageId: string; relationType: TaskPageRelation }) =>
      linkTaskPage(workspaceId, taskId, { pageId: pid, relationType }),
    onSuccess: () => { setPageQuery(''); invalidate(); toast.success('已关联笔记'); },
    onError: (e: Error) => toast.error(`关联失败：${e.message}`)
  });
  const removeMut = useMutation({
    mutationFn: (linkId: string) => unlinkTaskPage(workspaceId, taskId, linkId),
    onSuccess: invalidate,
    onError: (e: Error) => toast.error(`移除失败：${e.message}`)
  });
  const retryLinkMut = useMutation({
    mutationFn: (link: FailedLink) => linkTaskPage(workspaceId, taskId, {
      pageId: link.pageId, relationType: link.relation
    }),
    onSuccess: () => { setFailedLink(null); invalidate(); toast.success('已重新关联笔记'); },
    onError: (e: Error) => toast.error(`重试关联失败：${e.message}`)
  });

  const createNote = async (kind: CreateKind, spaceId: string, title: string) => {
    const output = kind === 'output';
    const noteRelation: TaskPageRelation = output ? 'output' : relation;
    const source = links.find((l) => l.relationType === 'source');
    const sourceLine = source ? `来源页面：${source.title || '来源笔记'}（/p/${source.pageId}）` : '';
    const body = output
      ? `成果：${taskTitle}\n\n任务说明：${taskNotes || '（暂无说明）'}\n${sourceLine}\n\n成果记录：\n`
      : '';
    try {
      const { page } = await post<{ page: { id: string } }>('/api/pages', {
        spaceId,
        title,
        textContent: body,
        ...(output ? {
          contentJson: {
            type: 'doc',
            content: [
              { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: `成果：${taskTitle}` }] },
              { type: 'paragraph', content: [{ type: 'text', text: `任务说明：${taskNotes || '（暂无说明）'}` }] },
              ...(source ? [{
                type: 'paragraph',
                content: [
                  { type: 'text', text: '来源页面：' },
                  { type: 'text', text: source.title || '来源笔记', marks: [{ type: 'link', attrs: { href: `/p/${source.pageId}` } }] }
                ]
              }] : []),
              { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '成果记录' }] },
              { type: 'paragraph' }
            ]
          }
        } : {})
      });
      rememberSpace(spaceId);
      setLastCreated({ pageId: page.id, title });
      await invalidate();
      try {
        await linkTaskPage(workspaceId, taskId, { pageId: page.id, relationType: noteRelation });
        setFailedLink(null);
        toast.success(output ? '已生成成果笔记' : '已新建并关联笔记');
      } catch {
        setFailedLink({ pageId: page.id, title, relation: noteRelation });
        toast.error('笔记已创建，但关联失败：可打开笔记或重试关联');
      }
      setPageQuery('');
      setPickerOpen(false);
      setPendingCreate(null);
    } catch (e) {
      toast.error(`创建笔记失败：${(e as Error).message}`);
    }
  };

  const requestCreate = (kind: CreateKind) => {
    const title = kind === 'output' ? `成果：${taskTitle}` : pageQuery.trim();
    if (!title) return;
    if (!explicitSpaceId) {
      setPendingCreate(kind);
      return;
    }
    void createNote(kind, explicitSpaceId, title);
  };

  return (
    <div className="rp-section rp-links">
      <div className="rp-section-head">
        <label><Link2 size={12} /> 关联笔记</label>
        <div className="rp-link-head-actions">
          <button className="ghost sm" onClick={() => requestCreate('output')}>+ 生成成果笔记</button>
          <button className="ghost sm" onClick={() => setPickerOpen((v) => !v)}>+ 添加关联笔记</button>
        </div>
      </div>

      {pendingCreate && !explicitSpaceId && (
        <div className="rp-link-space-pick">
          <div className="rp-link-empty">选择新建笔记的目标空间</div>
          {spacesQ.isLoading && <div className="rp-link-empty">加载空间…</div>}
          {validSpaces.map((s) => (
            <button
              key={s.id}
              className="rp-link-candidate"
              onClick={() => {
                const kind = pendingCreate;
                void createNote(kind, s.id, kind === 'output' ? `成果：${taskTitle}` : pageQuery.trim());
              }}
            >
              <FileText size={12} /> {s.name}
            </button>
          ))}
          <button className="rp-link-candidate" onClick={() => setPendingCreate(null)}>取消</button>
        </div>
      )}

      {lastCreated && (
        <div className="rp-link-row rp-link-created">
          <span className="muted small">已创建「{lastCreated.title}」</span>
          <button className="rp-link-open" onClick={() => navigate(urls.page(lastCreated.pageId))}>打开笔记</button>
        </div>
      )}
      {failedLink && (
        <div className="rp-link-row rp-link-failed">
          <span className="muted small">笔记已创建，关联未完成</span>
          <button className="rp-link-open" onClick={() => navigate(urls.page(failedLink.pageId))}>打开笔记</button>
          <button className="ghost sm" disabled={retryLinkMut.isPending} onClick={() => retryLinkMut.mutate(failedLink)}>重试关联</button>
        </div>
      )}

      {pickerOpen && (
        <div className="rp-link-picker">
          <div className="rp-link-picker-row">
            <select value={relation} onChange={(e) => setRelation(e.target.value as TaskPageRelation)}>
              {RELATION_GROUPS.map((g) => <option key={g.key} value={g.key}>{g.label}</option>)}
            </select>
          </div>
          <input
            className="rp-link-search"
            value={pageQuery}
            onChange={(e) => setPageQuery(e.target.value)}
            placeholder="搜索笔记标题或输入新标题…"
          />
          {pagesQ.isLoading ? (
            <div className="rp-link-empty">加载笔记…</div>
          ) : (
            <div className="rp-link-candidates">
              {candidates.length === 0 && !q && <div className="rp-link-empty">当前工作区暂无笔记，输入标题可直接新建。</div>}
              {candidates.map((p, i) => (
                <Fragment key={p.id}>
                  {(i === 0 || candidates[i - 1].spaceName !== p.spaceName) && (
                    <div className="rp-link-space">{p.spaceName}</div>
                  )}
                  <button
                    className="rp-link-candidate"
                    disabled={addMut.isPending}
                    onClick={() => addMut.mutate({ pageId: p.id, relationType: relation })}
                  >
                    <FileText size={12} /> {p.title || '未命名笔记'}
                  </button>
                </Fragment>
              ))}
              {q && !hasExactMatch && (
                <button
                  className="rp-link-create"
                  disabled={!!pendingCreate}
                  onClick={() => requestCreate('link')}
                >
                  <PlusCircle size={13} /> 新建笔记「{pageQuery.trim()}」并关联
                </button>
              )}
            </div>
          )}
          {pagesQ.isError && <div className="rp-ai-error">笔记列表加载失败：{(pagesQ.error as Error).message}</div>}
        </div>
      )}

      {linksQ.isLoading && <div className="muted small">加载关联…</div>}
      {linksQ.isError && <div className="rp-ai-error">关联加载失败：{(linksQ.error as Error).message}</div>}
      {!linksQ.isLoading && !linksQ.isError && links.length === 0 && (
        <div className="muted small">还没有关联笔记。</div>
      )}

      {RELATION_GROUPS.map((g) => {
        const group = links.filter((l) => l.relationType === g.key);
        return (
          <div key={g.key} className="rp-link-group">
            <div className="rp-link-group-head">{g.label}<span>{group.length}</span></div>
            {group.map((l) => (
              <div key={l.linkId} className="rp-link-row">
                <button className="rp-link-open" onClick={() => {
                  // Only source links carry a block identity. Reference/output
                  // links keep opening the whole page.
                  const target = l.relationType === 'source' && l.sourceBlockId
                    ? `${urls.page(l.pageId)}?blockId=${l.sourceBlockId}`
                    : urls.page(l.pageId);
                  if (l.relationType === 'source' && l.sourceBlockId) setBlockScroll(l.pageId, l.sourceBlockId);
                  navigate(target);
                }}>
                  <FileText size={12} />
                  <span>{l.title || '未命名笔记'}</span>
                </button>
                <button className="rp-link-remove" title="移除关联" disabled={removeMut.isPending}
                  onClick={() => removeMut.mutate(l.linkId)}>
                  <X size={12} />
                </button>
              </div>
            ))}
            {group.length === 0 && <div className="rp-link-empty">暂无{g.label}笔记</div>}
          </div>
        );
      })}
    </div>
  );
}

/** Read-only notes view that linkifies URLs; click to switch to editing. */
function NotesView({ text, onClick }: { text: string; onClick: () => void }) {
  const parts = text.split(URL_RE);
  return (
    <div className="rp-notes-view" onClick={onClick}>
      {text
        ? parts.map((part, i) =>
            part.match(URL_RE) ? (
              <a
                key={i}
                href={part}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
              >
                {part} <ExternalLink size={10} />
              </a>
            ) : (
              <span key={i}>{part}</span>
            )
          )
        : <span className="rp-notes-empty">添加笔记、链接或说明…</span>}
    </div>
  );
}

export function RightPanel({
  workspaceId, task, tasks, projects, onUpdateTask, onAddTask, onDeleteTask, onAddSubtasks, onSelectTask, onClose
}: RightPanelProps) {
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [advice, setAdvice] = useState<{ id: string; reason: string }[] | null>(null);
  const [editingNotes, setEditingNotes] = useState(false);
  const [draftTitle, setDraftTitle] = useState(task?.title ?? '');
  const [draftNotes, setDraftNotes] = useState(task?.notes ?? '');

  // Text fields are debounced: a keystroke must not trigger a task PATCH on
  // every character (recurring parents used to rebuild their whole series).
  const onUpdateRef = useRef(onUpdateTask);
  useEffect(() => { onUpdateRef.current = onUpdateTask; }, [onUpdateTask]);
  const pendingRef = useRef<Map<string, { id: string; updates: Partial<Task> }>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const flushPending = useCallback(() => {
    timersRef.current.forEach(clearTimeout);
    timersRef.current.clear();
    pendingRef.current.forEach(({ id, updates }) => onUpdateRef.current(id, updates));
    pendingRef.current.clear();
  }, []);
  const debouncedUpdate = useCallback((id: string, updates: Partial<Task>) => {
    const key = Object.keys(updates)[0] ?? 'field';
    const timer = timersRef.current.get(key);
    if (timer) clearTimeout(timer);
    pendingRef.current.set(key, { id, updates });
    timersRef.current.set(key, setTimeout(() => {
      const pending = pendingRef.current.get(key);
      timersRef.current.delete(key);
      pendingRef.current.delete(key);
      if (pending) onUpdateRef.current(pending.id, pending.updates);
    }, 300));
  }, []);

  useEffect(() => {
    flushPending();
    setEditingNotes(false);
    setAiError(null);
    setDraftTitle(task?.title ?? '');
    setDraftNotes(task?.notes ?? '');
  }, [task?.id, flushPending]);
  useEffect(() => () => flushPending(), [flushPending]);

  // All execution sessions belonging to this task's family, in time order.
  const sessions = useMemo(() => {
    if (!task) return [];
    const rootId = task.parentTaskId || task.id;
    return tasks
      .filter((t) => t.id === rootId || t.parentTaskId === rootId)
      .sort((a, b) => {
        const at = a.startDate ? new Date(a.startDate).getTime() : 0;
        const bt = b.startDate ? new Date(b.startDate).getTime() : 0;
        return at !== bt
          ? at - bt
          : new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      });
  }, [task, tasks]);

  const addSession = () => {
    if (!task) return;
    const rootId = task.parentTaskId || task.id;
    const start = task.startDate ? addDays(task.startDate, 1) : new Date();
    onAddTask(task.title, {
      projectId: task.projectId,
      context: task.context,
      parentTaskId: rootId,
      status: 'scheduled',
      startDate: start.toISOString(),
      endDate: task.endDate ? addDays(task.endDate, 1).toISOString() : null,
      estimatedDuration: task.estimatedDuration,
      tags: task.tags
    });
  };

  const runBreakdown = async () => {
    if (!task) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const { subtasks } = await aiBreakdown(workspaceId, {
        taskId: task.id, title: task.title, notes: task.notes ?? undefined
      });
      if (subtasks.length) {
        onAddSubtasks(subtasks.map((s) => ({
          title: s.title,
          estimatedDuration: s.estimatedDuration,
          status: 'next' as TaskStatus,
          projectId: task.projectId,
          context: task.context,
          parentTaskId: task.id
        })));
      }
    } catch (e) {
      setAiError((e as Error).message);
    } finally {
      setAiLoading(false);
    }
  };

  const runPrioritize = async () => {
    setAiLoading(true);
    setAiError(null);
    try {
      const { ranking } = await aiPrioritize(workspaceId);
      setAdvice(ranking);
    } catch (e) {
      setAiError((e as Error).message);
    } finally {
      setAiLoading(false);
    }
  };

  /** Apply an HH:mm value onto the existing date part of startDate/endDate. */
  const setTime = (field: 'startDate' | 'endDate', value: string) => {
    if (!task || !value) return;
    const [h, m] = value.split(':').map(Number);
    const base = task[field] ? new Date(task[field]!) : new Date();
    base.setHours(h, m, 0, 0);
    onUpdateTask(task.id, { [field]: base.toISOString() });
  };

  return (
    <aside className={`right-panel${task ? '' : ' rp-idle'}`}>
      <div className="rp-head">
        <Clock size={14} />
        <span>{task ? '任务详情' : '专注实验室'}</span>
        {task && onClose && (
          <button className="icon-btn rp-close" title="关闭详情" aria-label="关闭详情" onClick={onClose}>
            <X size={14} />
          </button>
        )}
      </div>

      <div className="rp-body">
        {!task ? (
          <div className="rp-empty">
            <div className="rp-empty-icon"><Bot size={32} /></div>
            <h3>专注实验室</h3>
            <p>让 AI 帮你理清今天的重心</p>

            <button className="btn-secondary rp-ai-btn" onClick={runPrioritize} disabled={aiLoading}>
              {aiLoading ? '分析中…' : <><Sparkles size={16} /> 分析当日重心</>}
            </button>

            {aiError && <div className="rp-ai-error">{aiError}</div>}

            {advice && advice.length > 0 && (
              <div className="rp-advice">
                <h4><Sparkles size={14} /> AI 智能教练建议</h4>
                <ol>
                  {advice.map((r) => {
                    const t = tasks.find((x) => x.id === r.id);
                    if (!t) return null;
                    return (
                      <li key={r.id}>
                        <button className="rp-advice-item" onClick={() => onSelectTask(t)}>
                          <strong>{t.title}</strong>
                          {r.reason && <span>{r.reason}</span>}
                        </button>
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}
          </div>
        ) : (
          <div className="rp-form">
            <div className="rp-field">
              <label>核心任务标题</label>
              <input
                className="rp-title-input"
                value={draftTitle}
                onChange={(e) => { setDraftTitle(e.target.value); debouncedUpdate(task.id, { title: e.target.value }); }}
                onBlur={flushPending}
                placeholder="任务名称…"
              />
            </div>

            <div className="rp-grid-2">
              <div className="rp-field">
                <label><Clock size={10} /> 状态</label>
                <select
                  value={task.status}
                  onChange={(e) => onUpdateTask(task.id, { status: e.target.value as TaskStatus })}
                >
                  {GTD_COLUMNS.map((c) => (
                    <option key={c.key} value={c.key}>{c.label}</option>
                  ))}
                </select>
              </div>
              <div className="rp-field">
                <label><Flag size={10} /> 优先级</label>
                <select
                  value={task.priority}
                  onChange={(e) => onUpdateTask(task.id, { priority: e.target.value as TaskPriority })}
                >
                  {(Object.keys(PRIORITY_META) as TaskPriority[]).map((p) => (
                    <option key={p} value={p}>{PRIORITY_META[p].label}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="rp-grid-2">
              <div className="rp-field">
                <label><Calendar size={10} /> 截止日期</label>
                <input
                  type="date"
                  value={task.dueDate ? format(task.dueDate, 'yyyy-MM-dd') : ''}
                  onChange={(e) => {
                    if (!e.target.value) { onUpdateTask(task.id, { dueDate: null }); return; }
                    const d = new Date(e.target.value);
                    d.setHours(23, 59, 59, 999);
                    onUpdateTask(task.id, { dueDate: d.toISOString() });
                  }}
                />
              </div>
              <div className="rp-field">
                <label><Repeat size={10} /> 循环周期</label>
                <select
                  value={task.recurrenceUnit ?? ''}
                  onChange={(e) =>
                    onUpdateTask(task.id, {
                      recurrenceUnit: (e.target.value || null) as RecurrenceUnit | null,
                      recurrenceInterval: e.target.value ? task.recurrenceInterval || 1 : null
                    })
                  }
                >
                  <option value="">不重复</option>
                  <option value="day">每日循环</option>
                  <option value="week">每周循环</option>
                  <option value="month">每月循环</option>
                  <option value="year">每年循环</option>
                </select>
              </div>
              <div className="rp-field">
                <label>预计时长 (分钟)</label>
                <input
                  type="number"
                  min={0}
                  step={5}
                  value={task.estimatedDuration}
                  onChange={(e) =>
                    onUpdateTask(task.id, { estimatedDuration: Math.max(0, Number(e.target.value) || 0) })
                  }
                />
              </div>
            </div>

            {task.recurrenceUnit && (
              <div className="rp-callout">
                <div className="rp-callout-head"><Repeat size={12} /> 循环截止日期</div>
                <input
                  type="date"
                  value={task.recurrenceEndDate ? format(task.recurrenceEndDate, 'yyyy-MM-dd') : ''}
                  onChange={(e) => {
                    if (!e.target.value) {
                      onUpdateTask(task.id, { recurrenceEndDate: null });
                      return;
                    }
                    const d = new Date(e.target.value);
                    d.setHours(23, 59, 59, 999);
                    onUpdateTask(task.id, { recurrenceEndDate: d.toISOString() });
                  }}
                />
                <p className="rp-hint">完成当前任务后，会按周期自动生成下一个实例。</p>
              </div>
            )}

            <TaskLinks
              key={task.id}
              workspaceId={workspaceId}
              taskId={task.id}
              spaceId={task.spaceId}
              taskTitle={task.title}
              taskNotes={task.notes}
            />

            <div className="rp-field">
              <label><Briefcase size={10} /> 所属项目</label>
              <select
                value={task.projectId ?? ''}
                onChange={(e) => onUpdateTask(task.id, { projectId: e.target.value || null })}
              >
                <option value="">(无项目)</option>
                {projects.filter((p) => !p.archived).map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>

            <div className="rp-field">
              <label>进度 {task.progress}%</label>
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={task.progress}
                onChange={(e) => onUpdateTask(task.id, { progress: Number(e.target.value) })}
              />
            </div>

            <div className="rp-section">
              <div className="rp-section-head">
                <label><History size={14} /> 分段执行计划</label>
                <button className="icon-btn" onClick={addSession} title="增加一个执行块">
                  <PlusCircle size={16} />
                </button>
              </div>
              <div className="rp-sessions">
                {sessions.map((s, i) => (
                  <button
                    key={s.id}
                    className={`rp-session${s.id === task.id ? ' is-active' : ''}`}
                    onClick={() => onSelectTask(s)}
                  >
                    <span className="rp-session-label">
                      <span className={`rp-session-dot${s.status === 'done' ? ' is-done' : ''}`} />
                      {!s.parentTaskId ? '原始主任务' : `行动分段 ${i + 1}`}
                      {s.status === 'done' && '（已完成）'}
                    </span>
                    <span className="rp-session-time">
                      {s.startDate ? format(s.startDate, 'MM/dd HH:mm') : '--/--'}
                    </span>
                  </button>
                ))}
                {sessions.length <= 1 && <div className="rp-sessions-empty">单次任务</div>}
              </div>
            </div>

            <div className="rp-field">
              <label><Calendar size={10} /> 执行时段</label>
              <div className="rp-timebox">
                <input
                  type="time"
                  value={task.startDate ? format(task.startDate, 'HH:mm') : ''}
                  onChange={(e) => setTime('startDate', e.target.value)}
                />
                <ArrowRight size={14} />
                <input
                  type="time"
                  value={task.endDate ? format(task.endDate, 'HH:mm') : ''}
                  onChange={(e) => setTime('endDate', e.target.value)}
                />
              </div>
              {task.startDate && (
                <div className="rp-date-chip">
                  选定日期：<strong>{format(task.startDate, 'yyyy-MM-dd')}</strong>
                </div>
              )}
            </div>

            <div className="rp-field">
              <label>上下文 / 标签</label>
              <input
                value={task.context ?? ''}
                placeholder="@电脑 / @外出"
                onChange={(e) => onUpdateTask(task.id, { context: e.target.value || null })}
              />
            </div>

            <div className="rp-field">
              <label>备注与细节</label>
              {editingNotes ? (
                <textarea
                  autoFocus
                  rows={8}
                  value={draftNotes}
                  placeholder="详情…"
                  onBlur={() => { setEditingNotes(false); flushPending(); }}
                  onChange={(e) => { setDraftNotes(e.target.value); debouncedUpdate(task.id, { notes: e.target.value }); }}
                />
              ) : (
                <NotesView text={task.notes ?? ''} onClick={() => setEditingNotes(true)} />
              )}
            </div>

            <div className="rp-section">
              <h4 className="rp-ai-title"><Sparkles size={14} /> AI 任务拆解</h4>
              <button className="btn-secondary rp-ai-btn" onClick={runBreakdown} disabled={aiLoading}>
                {aiLoading ? '正在生成…' : <><Bot size={16} /> 智能分解为子任务</>}
              </button>
              {aiError && <div className="rp-ai-error">{aiError}</div>}
            </div>

            {task.status !== 'cancelled' && (
              <button className="rp-delete" onClick={() => onUpdateTask(task.id, { status: 'cancelled' })}>
                🚫 取消此任务（不计入完成率）
              </button>
            )}
            <button className="rp-delete" onClick={() => onDeleteTask(task.id)}>
              <Trash2 size={16} /> 永久删除此任务
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
