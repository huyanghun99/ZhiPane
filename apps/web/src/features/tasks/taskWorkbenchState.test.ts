import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type TaskWorkbenchState,
  defaultTaskWorkbenchState,
  parseTaskWorkbenchState,
  toDateKey,
  validateProjectScope,
  workbenchStorageKey
} from './taskWorkbenchState';

const NOW = new Date(2026, 5, 15, 12, 0, 0);

// Vitest runs in Node by default; provide a minimal sessionStorage for the
// legacy-migration test without changing the whole project's test environment.
const store = new Map<string, string>();
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear()
});

beforeEach(() => {
  store.clear();
});

describe('defaultTaskWorkbenchState', () => {
  it('defaults to kanban, all projects, week calendar, today range, showCompleted', () => {
    const state = defaultTaskWorkbenchState(NOW);
    expect(state).toEqual({
      view: 'kanban',
      projectId: null,
      todayOnly: false,
      candidateBucket: 'all',
      calendarMode: 'week',
      calendarDate: '2026-06-15',
      rangeStart: '2026-06-15',
      rangeEnd: '2026-06-29',
      showCompleted: true
    });
  });
});

describe('workbenchStorageKey', () => {
  it('isolates by user and workspace', () => {
    expect(workbenchStorageKey('u1', 'w1')).not.toBe(workbenchStorageKey('u1', 'w2'));
    expect(workbenchStorageKey('u1', 'w1')).not.toBe(workbenchStorageKey('u2', 'w1'));
  });
});

describe('parseTaskWorkbenchState', () => {
  it('falls back to defaults on invalid JSON / arrays / non-objects', () => {
    expect(parseTaskWorkbenchState('{bad', NOW)).toEqual(defaultTaskWorkbenchState(NOW));
    expect(parseTaskWorkbenchState('[]', NOW)).toEqual(defaultTaskWorkbenchState(NOW));
    expect(parseTaskWorkbenchState('null', NOW)).toEqual(defaultTaskWorkbenchState(NOW));
  });

  it('falls back per-field on invalid enums and dates', () => {
    const state = parseTaskWorkbenchState(JSON.stringify({
      view: 'timeline',
      projectId: 123,
      todayOnly: 'yes',
      candidateBucket: 'done',
      calendarMode: 'year',
      calendarDate: '2026-13-40',
      rangeStart: 'not-a-date',
      rangeEnd: null,
      showCompleted: 'true'
    }), NOW);
    expect(state).toEqual(defaultTaskWorkbenchState(NOW));
  });

  it('keeps valid values across all fields', () => {
    const payload = {
      view: 'calendar', projectId: 'p1', todayOnly: true, candidateBucket: 'inbox',
      calendarMode: 'day', calendarDate: '2026-06-20', rangeStart: '2026-06-01',
      rangeEnd: '2026-06-30', showCompleted: false
    };
    expect(parseTaskWorkbenchState(JSON.stringify(payload), NOW)).toEqual(payload);
  });

  it('migrates legacy p_<id> project hint without reviving old status buckets', () => {
    sessionStorage.setItem('zp.taskFilter', 'p_legacy');
    const state = parseTaskWorkbenchState(null, NOW);
    expect(state.projectId).toBe('legacy');
    expect(state.candidateBucket).toBe('all');
    expect(state.todayOnly).toBe(false);

    sessionStorage.setItem('zp.taskFilter', 'inbox');
    expect(parseTaskWorkbenchState(null, NOW).projectId).toBe(null);
  });
});

describe('validateProjectScope', () => {
  const base = { ...defaultTaskWorkbenchState(NOW), projectId: 'p1' } as TaskWorkbenchState;

  it('keeps the project when query is still loading / failed (null)', () => {
    expect(validateProjectScope(base, null).projectId).toBe('p1');
  });

  it('clears a missing project only after a successful load', () => {
    expect(validateProjectScope(base, [{ id: 'p2' }]).projectId).toBe(null);
    expect(validateProjectScope(base, [{ id: 'p1' }]).projectId).toBe('p1');
  });
});

describe('toDateKey', () => {
  it('uses local date components, not UTC', () => {
    expect(toDateKey(new Date(2026, 5, 15, 23, 59))).toBe('2026-06-15');
  });
});
