import { useState } from 'react';
import {
  Archive, FolderPlus, Trash2, Edit2, Plus, Inbox, Zap, CalendarPlus, ListFilter
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { TaskCard } from './TaskCard';
import { ProjectModal } from './ProjectModal';
import { type Task, type Project } from '../api';
import type { CandidateBucket, TaskWorkbenchState } from '../taskWorkbenchState';
import { selectCandidates } from '../taskSelectors';

/** @deprecated Import from `../taskSelectors` instead. */
export { isTodayTask } from '../taskSelectors';

interface TasksSidebarProps {
  tasks: Task[];
  projects: Project[];
  state: TaskWorkbenchState;
  onProjectChange: (projectId: string | null) => void;
  onCandidateBucketChange: (bucket: CandidateBucket) => void;
  onAddTask: (title: string) => void;
  onSelectTask: (task: Task) => void;
  onToggleStatus: (task: Task) => void;
  onAddProject: (name: string, color: string) => void;
  onUpdateProject: (id: string, updates: Partial<Project>) => void;
  onDeleteProject: (project: Project) => void;
  selectedTaskId?: string | null;
}

const BUCKETS: { key: CandidateBucket; label: string; icon: LucideIcon }[] = [
  { key: 'all', label: '全部', icon: ListFilter },
  { key: 'inbox', label: '收件箱', icon: Inbox },
  { key: 'next', label: '下一步', icon: Zap },
  { key: 'today', label: '今日计划', icon: CalendarPlus }
];

export function TasksSidebar({
  tasks, projects, state, onProjectChange, onCandidateBucketChange, onAddTask,
  onSelectTask, onToggleStatus, onAddProject, onUpdateProject, onDeleteProject, selectedTaskId
}: TasksSidebarProps) {
  const [quickTitle, setQuickTitle] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);

  const activeProjects = projects.filter((p) => !p.archived);
  const archivedProjects = projects.filter((p) => p.archived);

  // Candidate pool is only meaningful in calendar mode.
  const showCandidates = state.view === 'calendar';
  const candidates = showCandidates
    ? selectCandidates(tasks, state.projectId, state.candidateBucket)
    : [];

  return (
    <aside className="tasks-sidebar">
      <ProjectModal
        isOpen={modalOpen}
        project={editing}
        onClose={() => setModalOpen(false)}
        onSave={(name, color) => {
          if (editing) onUpdateProject(editing.id, { name, color });
          else onAddProject(name, color);
        }}
      />

      <div className="ts-quickadd">
        <Plus size={14} />
        <input
          value={quickTitle}
          onChange={(e) => setQuickTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && quickTitle.trim()) {
              onAddTask(quickTitle.trim());
              setQuickTitle('');
            }
          }}
          placeholder="快速收集任务…"
        />
      </div>

      <div className="ts-scroll">
        <nav className="ts-nav">
          <button
            className={`ts-nav-item${state.projectId === null ? ' is-active' : ''}`}
            onClick={() => onProjectChange(null)}
          >
            <span className="ts-nav-label">全部任务</span>
          </button>
        </nav>

        <div className="ts-projects">
          <div className="ts-projects-head">
            <span>项目</span>
            <button
              className="icon-btn"
              title="新建项目"
              onClick={() => { setEditing(null); setModalOpen(true); }}
            >
              <FolderPlus size={14} />
            </button>
          </div>

          {activeProjects.map((p) => (
            <div
              key={p.id}
              className={`ts-project${state.projectId === p.id ? ' is-active' : ''}`}
              onClick={() => onProjectChange(p.id)}
            >
              <span className="ts-project-name">
                <span className="ts-project-dot" style={{ background: p.color }} />
                {p.name}
              </span>
              <span className="ts-project-actions">
                <button
                  className="icon-btn"
                  title="编辑"
                  onClick={(e) => { e.stopPropagation(); setEditing(p); setModalOpen(true); }}
                >
                  <Edit2 size={12} />
                </button>
                <button
                  className="icon-btn"
                  title="归档"
                  onClick={(e) => { e.stopPropagation(); onUpdateProject(p.id, { archived: true }); }}
                >
                  <Archive size={12} />
                </button>
                <button
                  className="icon-btn danger"
                  title="删除"
                  onClick={(e) => { e.stopPropagation(); onDeleteProject(p); }}
                >
                  <Trash2 size={12} />
                </button>
              </span>
            </div>
          ))}

          {archivedProjects.length > 0 && (
            <button className="ts-archive-toggle" onClick={() => setShowArchived((v) => !v)}>
              {showArchived ? '隐藏已归档' : `显示已归档 (${archivedProjects.length})`}
            </button>
          )}

          {showArchived && archivedProjects.map((p) => (
            <div key={p.id} className="ts-project is-archived">
              <span className="ts-project-name">{p.name}</span>
              <button
                className="icon-btn"
                title="取消归档"
                onClick={() => onUpdateProject(p.id, { archived: false })}
              >
                <Archive size={12} />
              </button>
            </div>
          ))}
        </div>

        {showCandidates && (
          <div className="ts-candidates">
            <div className="ts-candidates-head">
              <span>待排期</span>
              <button
                className="icon-btn"
                title="清除候选筛选"
                onClick={() => onCandidateBucketChange('all')}
              >
                <ListFilter size={14} />
              </button>
            </div>
            <div className="ts-buckets">
              {BUCKETS.map(({ key, label, icon: Icon }) => (
                <button
                  key={key}
                  className={`ts-bucket${state.candidateBucket === key ? ' is-active' : ''}`}
                  onClick={() => onCandidateBucketChange(key)}
                >
                  <Icon size={12} /> {label}
                </button>
              ))}
            </div>
            <div className="ts-candidates-body">
              {candidates.length === 0 && <div className="ts-list-empty">暂无待排期任务</div>}
              {candidates.map((task) => {
                const project = projects.find((p) => p.id === task.projectId);
                return (
                  <TaskCard
                    key={task.id}
                    task={task}
                    projectColor={project?.color}
                    projectName={project?.name}
                    onSelect={onSelectTask}
                    onToggleStatus={onToggleStatus}
                    selected={selectedTaskId === task.id}
                    compact
                  />
                );
              })}
            </div>
          </div>
        )}
      </div>

    </aside>
  );
}
