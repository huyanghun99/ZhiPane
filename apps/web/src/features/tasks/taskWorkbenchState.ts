/** Pure parsing / defaults / validation for the workspace-isolated task workbench. */

export type CandidateBucket = 'all' | 'inbox' | 'next' | 'today';
export type WorkbenchView = 'kanban' | 'calendar' | 'gantt';
export type CalendarMode = 'day' | 'week' | 'month';

export interface TaskWorkbenchState {
  view: WorkbenchView;
  projectId: string | null;
  todayOnly: boolean;
  candidateBucket: CandidateBucket;
  calendarMode: CalendarMode;
  calendarDate: string; // YYYY-MM-DD, local date
  rangeStart: string;
  rangeEnd: string;
  showCompleted: boolean; // calendar / gantt only, default true
}

const VIEWS: WorkbenchView[] = ['kanban', 'calendar', 'gantt'];
const BUCKETS: CandidateBucket[] = ['all', 'inbox', 'next', 'today'];
const CALENDAR_MODES: CalendarMode[] = ['day', 'week', 'month'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const pad = (n: number) => String(n).padStart(2, '0');

export function toDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function addDaysKey(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y!, m! - 1, d!);
  date.setDate(date.getDate() + days);
  return toDateKey(date);
}

function validDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(y!, m! - 1, d!);
  return (
    date.getFullYear() === y &&
    date.getMonth() === m! - 1 &&
    date.getDate() === d
  );
}

export function defaultTaskWorkbenchState(now: Date = new Date()): TaskWorkbenchState {
  const today = toDateKey(now);
  return {
    view: 'kanban',
    projectId: null,
    todayOnly: false,
    candidateBucket: 'all',
    calendarMode: 'week',
    calendarDate: today,
    rangeStart: today,
    rangeEnd: addDaysKey(today, 14),
    showCompleted: true
  };
}

export function workbenchStorageKey(userId: string, workspaceId: string): string {
  return `zp.taskWorkbench.${userId}.${workspaceId}`;
}

const LEGACY_KEY = 'zp.taskFilter';

/** Read the legacy filter only as a migration hint (never as a global bucket). */
export function readLegacyProjectHint(): string | null {
  try {
    const raw = sessionStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    if (raw.startsWith('p_')) return raw.slice(2);
  } catch { /* storage unavailable */ }
  return null;
}

function enumValue<T extends string>(value: unknown, allowed: T[], fallback: T): T {
  return typeof value === 'string' && (allowed as string[]).includes(value) ? (value as T) : fallback;
}

/** Parse a stored JSON payload into a validated state, falling back per field. */
export function parseTaskWorkbenchState(raw: string | null, now: Date = new Date()): TaskWorkbenchState {
  const fallback = defaultTaskWorkbenchState(now);
  const migratedProject = readLegacyProjectHint();
  if (!raw) return { ...fallback, projectId: fallback.projectId ?? migratedProject };
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return { ...fallback, projectId: migratedProject }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ...fallback, projectId: migratedProject };
  const v = data as Record<string, unknown>;

  return {
    view: enumValue(v.view, VIEWS, fallback.view),
    projectId: typeof v.projectId === 'string' && v.projectId ? v.projectId : (migratedProject ?? null),
    todayOnly: typeof v.todayOnly === 'boolean' ? v.todayOnly : fallback.todayOnly,
    candidateBucket: enumValue(v.candidateBucket, BUCKETS, fallback.candidateBucket),
    calendarMode: enumValue(v.calendarMode, CALENDAR_MODES, fallback.calendarMode),
    calendarDate: validDateKey(v.calendarDate) ? v.calendarDate : fallback.calendarDate,
    rangeStart: validDateKey(v.rangeStart) ? v.rangeStart : fallback.rangeStart,
    rangeEnd: validDateKey(v.rangeEnd) ? v.rangeEnd : fallback.rangeEnd,
    showCompleted: typeof v.showCompleted === 'boolean' ? v.showCompleted : fallback.showCompleted
  };
}

/** Only clear a persisted project once the project query has successfully loaded. */
export function validateProjectScope(
  state: TaskWorkbenchState,
  projects: { id: string }[] | null
): TaskWorkbenchState {
  if (!state.projectId || !projects) return state;
  return projects.some((p) => p.id === state.projectId)
    ? state
    : { ...state, projectId: null };
}
