import { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight, Brain, Check, CheckSquare, Clock, FileText, Loader2, PenLine, Star, Upload, Wand2
} from 'lucide-react';
import { api, post } from '../../api';
import { ImportModal } from '../../ImportModal';
import { useToast } from '../../components/Toast';
import { useFavorites } from '../../hooks/useFavorites';
import { SkeletonList } from '../../components/Skeleton';
import { EmptyState } from '../../components/EmptyState';
import { urls } from '../../nav';
import { listTasks, updateTask, linkTaskPage, createTask, type Task } from '../tasks/api';
import { isSameDay } from '../tasks/dateUtils';
import type { MainRoute, PageDetail, RagSession, Space, TreeNode, Workspace } from '../../types';

function flatten(tree: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (nodes: TreeNode[]) => { for (const n of nodes) { out.push(n); walk(n.children); } };
  walk(tree);
  return out;
}

function timeAgo(iso?: string): string {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  return new Date(iso).toLocaleDateString();
}

/**
 * Home is a single focused column. The first screen belongs to quick capture,
 * today's work and recent pages — not a wall of low-density metric cards.
 */
export function HomeView({ workspace, space, onSelectPage, onNavigate, onNewNote }: {
  workspace: Workspace;
  space: Space;
  onSelectPage: (id: string) => void;
  onNavigate: (r: MainRoute) => void;
  onNewNote: () => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const { favorites } = useFavorites();
  const [capture, setCapture] = useState('');
  const [captureMode, setCaptureMode] = useState<'note' | 'task'>('note');
  const captureRef = useRef<HTMLTextAreaElement | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [doneIds, setDoneIds] = useState<Set<string>>(() => new Set());

  const { data: treeData, isLoading: treeLoading } = useQuery<{ tree: TreeNode[] }>({
    queryKey: ['page-tree', space.id], queryFn: () => api(`/api/pages/tree?spaceId=${space.id}`)
  });
  const flat = useMemo(() => flatten(treeData?.tree ?? []), [treeData]);
  const recent = useMemo(() => [...flat].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, 5), [flat]);
  const favPages = useMemo(() => flat.filter((n) => favorites.has(n.id)), [flat, favorites]);

  const { data: wikiStats } = useQuery<{
    queued_sources: number; processing_sources: number; failed_sources: number; needs_review_count: number;
  }>({
    queryKey: ['wiki-stats', space.id], queryFn: () => api(`/api/llm-wiki/stats?spaceId=${space.id}`)
  });
  const needsReviewCount = wikiStats?.needs_review_count ?? 0;
  const queuedCount = wikiStats?.queued_sources ?? 0;

  const { data: taskData } = useQuery<{ tasks: Task[] }>({
    queryKey: ['tasks-all', workspace.id],
    queryFn: () => listTasks(workspace.id, {})
  });
  const todayTasks = useMemo(() => {
    const now = Date.now();
    const today = new Date(now);
    const active = (taskData?.tasks ?? []).filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    return active.filter((t) => t.status === 'today'
      || (t.dueDate && (new Date(t.dueDate).getTime() < now || isSameDay(t.dueDate, today)))
      || (t.startDate && isSameDay(t.startDate, today)));
  }, [taskData]);
  const overdueCount = todayTasks.filter((t) => t.dueDate && new Date(t.dueDate).getTime() < Date.now()).length;

  const { data: sessData, isLoading: sessLoading } = useQuery<{ sessions: RagSession[] }>({
    queryKey: ['rag-sessions', space.id],
    queryFn: () => api(`/api/rag/sessions?spaceId=${space.id}`)
  });
  const sessions = (sessData?.sessions ?? []).slice(0, 5);

  const quickCapture = useMutation({
    mutationFn: ({ text, openEditor }: { text: string; openEditor: boolean }) => {
      const title = text.split('\n')[0].slice(0, 60) || '快速记录';
      return post<{ page: PageDetail }>('/api/capture', {
        workspaceId: workspace.id, spaceId: space.id, title, content: text, tags: []
      }).then((res) => ({ res, text, openEditor }));
    },
    onSuccess: async ({ res, text, openEditor }) => {
      // Only clear the exact text that was submitted. A slower response must
      // not erase a second note the user started typing meanwhile.
      const stillSame = (captureRef.current?.value ?? '').trim() === text;
      if (stillSame) {
        setCapture('');
        requestAnimationFrame(() => captureRef.current?.focus());
      }
      await qc.invalidateQueries({ queryKey: ['page-tree', space.id] });
      if (openEditor) { onSelectPage(res.page.id); return; }
      // Stay on Home so连续记录 isn't interrupted by a navigation.
      toast.success('已存入收件箱', {
        action: { label: '查看 →', onClick: () => onSelectPage(res.page.id) },
        duration: 6000
      });
    },
    onError: (e: Error) => toast.error(`记录失败：${e.message}`)
  });

  const quickTask = useMutation({
    mutationFn: (text: string) => {
      const [first, ...rest] = text.split('\n');
      return createTask(workspace.id, {
        title: first.trim().slice(0, 60) || '快速任务',
        notes: rest.join('\n'),
        status: 'today'
      });
    },
    onSuccess: async ({ task }, text) => {
      const stillSame = (captureRef.current?.value ?? '').trim() === text;
      if (stillSame) {
        setCapture('');
        requestAnimationFrame(() => captureRef.current?.focus());
      }
      await qc.invalidateQueries({ queryKey: ['tasks-all', workspace.id] });
      toast.success('已创建今日任务', {
        action: { label: '查看 →', onClick: () => navigate(`${urls.tasks()}?taskId=${task.id}`) },
        duration: 6000
      });
    },
    onError: (e: Error) => toast.error(`创建任务失败：${e.message}`)
  });

  // Mark today's tasks done without leaving Home. The row is optimistically
  // styled as completed, then the shared queries are invalidated.
  const completeTaskMut = useMutation({
    mutationFn: (id: string) => updateTask(workspace.id, id, {
      status: 'done', progress: 100, completedAt: new Date().toISOString()
    }),
    onError: (e: Error, id) => {
      setDoneIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
      toast.error(`完成失败：${e.message}`);
    }
  });
  // Done → "生成成果笔记": create a note titled 《「任务名」成果》, link it back
  // as an output and open it. No confirmation dialog.
  const generateOutputNote = async (task: Task) => {
    const spaceId = task.spaceId || space.id;
    try {
      const { page } = await post<{ page: PageDetail }>('/api/pages', {
        spaceId, title: `《「${task.title}」成果》`, textContent: ''
      });
      await linkTaskPage(workspace.id, task.id, { pageId: page.id, relationType: 'output' });
      void qc.invalidateQueries({ queryKey: ['task-links', workspace.id, task.id] });
      void qc.invalidateQueries({ queryKey: ['page-tree', spaceId] });
      navigate(urls.page(page.id));
    } catch (e) {
      toast.error(`生成成果笔记失败：${(e as Error).message}`);
    }
  };

  const completeTask = (id: string) => {
    if (doneIds.has(id)) return;
    const task = (taskData?.tasks ?? []).find((t) => t.id === id);
    setDoneIds((prev) => new Set(prev).add(id));
    completeTaskMut.mutate(id, {
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ['tasks-all', workspace.id] });
        if (task) {
          toast.success('任务已完成', {
            action: { label: '生成成果笔记', onClick: () => { void generateOutputNote(task); } },
            duration: 8000
          });
        }
      }
    });
  };

  const submitCapture = (openEditor: boolean) => {
    const text = capture.trim();
    if (!text) return;
    if (captureMode === 'task') { quickTask.mutate(text); return; }
    quickCapture.mutate({ text, openEditor });
  };

  return (
    <div className="home-view">
      <div className="home-hero">
        <h1>{space.name}</h1>
        <span className="muted small">把想法留在这里，AI 会帮你整理成知识。</span>
      </div>

      {/* Quick capture — ⌘↵ stays put, ⌘⇧↵ jumps into the editor. */}
      <div className="home-capture">
        <PenLine size={18} className="home-capture-icon" />
        <div className="home-capture-main">
          <div style={{ display: 'inline-flex', alignSelf: 'flex-start', gap: 2, padding: 3, marginBottom: 8, background: 'var(--surface-2)', borderRadius: 'var(--radius-md)' }}>
            {([
              { mode: 'note' as const, label: '记笔记', icon: PenLine },
              { mode: 'task' as const, label: '建任务', icon: CheckSquare }
            ]).map(({ mode, label, icon: Icon }) => (
              <button
                key={mode}
                onClick={() => setCaptureMode(mode)}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 5, border: 0, cursor: 'pointer',
                  padding: '4px 10px', borderRadius: 'var(--radius-sm)', fontSize: 'var(--text-xs)',
                  background: captureMode === mode ? 'var(--surface)' : 'transparent',
                  color: captureMode === mode ? 'var(--primary)' : 'var(--text-2)',
                  boxShadow: captureMode === mode ? 'var(--shadow-sm)' : 'none',
                  fontWeight: captureMode === mode ? 600 : 500
                }}
              >
                <Icon size={13} /> {label}
              </button>
            ))}
          </div>
          <textarea
            ref={captureRef}
            value={capture}
            placeholder={captureMode === 'task' ? '快速新建一条今日任务…' : '快速记录一个想法…（第一行作为标题）'}
            rows={2}
            onChange={(e) => setCapture(e.target.value)}
            onKeyDown={(e) => {
              if (captureMode === 'task' && e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
                e.preventDefault();
                submitCapture(false);
                return;
              }
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                submitCapture(e.shiftKey);
              }
            }}
          />
          <div className="home-capture-actions">
            <span className="home-capture-hint">
              {captureMode === 'task'
                ? <><kbd>↵</kbd> 或 <kbd>⌘/Ctrl</kbd> + <kbd>↵</kbd> 创建今日任务</>
                : <><kbd>⌘/Ctrl</kbd> + <kbd>↵</kbd> 存入收件箱 · <kbd>⇧</kbd> 立即编辑</>}
            </span>
            <button className="ghost sm" onClick={() => setShowImport(true)}><Upload size={15} /> 导入</button>
            <button className="ghost sm" onClick={onNewNote}><FileText size={15} /> 新建笔记</button>
            {captureMode === 'note' && (
              <button className="ghost sm" disabled={!capture.trim()} onClick={() => submitCapture(true)}>记录并编辑</button>
            )}
            <button className="primary sm" disabled={!capture.trim()} onClick={() => submitCapture(false)}>
              {captureMode === 'task'
                ? (quickTask.isPending ? <Loader2 className="spin" size={15} /> : <CheckSquare size={15} />)
                : (quickCapture.isPending ? <Loader2 className="spin" size={15} /> : <PenLine size={15} />)}
              {captureMode === 'task' ? '建任务' : '记录'}
            </button>
          </div>
        </div>
      </div>

      {/* One lightweight status row instead of four tall stat cards. */}
      <div className="home-statusbar">
        <button className="home-status-item" onClick={() => onNavigate('organize')}>
          <Wand2 size={13} /> 待确认 <b>{needsReviewCount}</b>
        </button>
        {queuedCount > 0 && (
          <>
            <span className="home-status-sep">·</span>
            <span className="home-status-item"><span>排队</span> <b>{queuedCount}</b></span>
          </>
        )}
        <span className="home-status-sep">·</span>
        <button className="home-status-item" onClick={() => onNavigate('tasks')}>
          <CheckSquare size={13} /> 今日 <b>{todayTasks.length}</b>
        </button>
        {overdueCount > 0 && (
          <>
            <span className="home-status-sep">·</span>
            <button className="home-status-item alert" onClick={() => onNavigate('tasks')}>逾期 <b>{overdueCount}</b></button>
          </>
        )}
        <span className="home-status-sep">·</span>
        <button className="home-status-item" onClick={() => onNavigate('ask')}>
          <Brain size={13} /> 问答 <b>{sessions.length}</b>
        </button>
        <span className="home-status-sep">·</span>
        <span className="home-status-item"><Star size={13} /> 收藏 <b>{favPages.length}</b></span>
        <span className="spacer" />
        <span className="home-status-hint">按 ⌘K 搜索全部内容</span>
      </div>

      <div className="home-cols">
        <section className="home-card">
          <div className="home-card-head">
            <span><CheckSquare size={15} /> 今日任务</span>
            <button className="link-btn" onClick={() => onNavigate('tasks')}>去处理 <ArrowRight size={13} /></button>
          </div>
          {todayTasks.length === 0 && (
            <EmptyState icon={<CheckSquare size={26} />} title="今天没有待办" hint="收件箱清零后，在这里安排下一步行动。" />
          )}
          {todayTasks.slice(0, 6).map((t) => {
            const done = doneIds.has(t.id);
            return (
              <div
                key={t.id}
                className={`home-row${done ? ' done' : ''}`}
                role="button"
                tabIndex={0}
                aria-label={t.title}
                onClick={() => navigate(`${urls.tasks()}?taskId=${t.id}`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigate(`${urls.tasks()}?taskId=${t.id}`); }
                }}
              >
                <button
                  className={`home-check${done ? ' checked' : ''}`}
                  title={done ? '已完成' : '标记完成'}
                  aria-label={done ? '已完成' : '标记完成'}
                  aria-pressed={done}
                  onClick={(e) => { e.stopPropagation(); completeTask(t.id); }}
                >
                  {done ? <Check size={14} /> : <CheckSquare size={14} />}
                </button>
                <span className="home-row-title">{t.title}</span>
                <span className="muted small">
                  {t.dueDate && new Date(t.dueDate).getTime() < Date.now() ? '逾期' : t.status === 'today' ? '今日' : '已排期'}
                </span>
              </div>
            );
          })}
        </section>

        <section className="home-card">
          <div className="home-card-head"><span><Clock size={15} /> 最近编辑</span></div>
          {treeLoading && <SkeletonList rows={4} />}
          {!treeLoading && recent.length === 0 && (
            <div className="home-empty-cta">
              <EmptyState icon={<FileText size={26} />} title="还没有笔记" hint="用上面的快速记录开始你的第一篇，或批量导入已有资料。" />
              <div className="home-empty-actions">
                <button className="primary sm" onClick={onNewNote}><FileText size={15} /> 新建笔记</button>
                <button className="ghost sm" onClick={() => setShowImport(true)}><Upload size={15} /> 导入 Markdown</button>
              </div>
            </div>
          )}
          {recent.map((n) => (
            <button key={n.id} className="home-row" onClick={() => onSelectPage(n.id)}>
              <FileText size={15} />
              <span className="home-row-title">{n.title || '未命名笔记'}</span>
              <span className="muted small">{timeAgo(n.updatedAt)}</span>
            </button>
          ))}
        </section>

        <section className="home-card">
          <div className="home-card-head"><span><Star size={15} /> 收藏</span></div>
          {favPages.length === 0 && (
            <EmptyState icon={<Star size={26} />} title="暂无收藏" hint="在笔记中点击星标即可收藏，方便随时回看。" />
          )}
          {favPages.slice(0, 6).map((n) => (
            <button key={n.id} className="home-row" onClick={() => onSelectPage(n.id)}>
              <Star size={14} fill="currentColor" className="home-row-star" />
              <span className="home-row-title">{n.title || '未命名笔记'}</span>
            </button>
          ))}
        </section>

        <section className="home-card">
          <div className="home-card-head">
            <span><Brain size={15} /> 最近问答</span>
            <button className="link-btn" onClick={() => onNavigate('ask')}>去提问 <ArrowRight size={13} /></button>
          </div>
          {sessLoading && <SkeletonList rows={3} />}
          {!sessLoading && sessions.length === 0 && (
            <EmptyState icon={<Brain size={26} />} title="还没有问答记录" hint="向知识库提问，答案会附带可点击的来源。" />
          )}
          {sessions.map((s) => (
            <button key={s.id} className="home-qa" onClick={() => navigate(`${urls.ask(space.id)}?sessionId=${s.id}`)}>
              <div className="home-qa-q">{s.query}</div>
              <div className="home-qa-a muted small">{s.answer.slice(0, 120)}</div>
            </button>
          ))}
        </section>
      </div>

      {showImport && (
        <ImportModal workspaceId={workspace.id} spaceId={space.id} spaceName={space.name}
          onClose={() => setShowImport(false)} onImported={(id) => { setShowImport(false); onSelectPage(id); }} />
      )}
    </div>
  );
}
