import { describe, expect, it } from 'vitest';
import type { Task, TaskStatus } from './api';
import {
  isCandidateTask, isPlacedTask, isTodayTask, selectCalendarTasks, selectCandidates, tasksInProject
} from './taskSelectors';

const NOW = new Date(2026, 5, 15, 12, 0, 0);

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    title: '任务',
    status: 'inbox' as TaskStatus,
    projectId: null,
    startDate: null,
    endDate: null,
    dueDate: null,
    estimatedDuration: 30,
    ...overrides
  } as Task;
}

function at(day: number, hour = 9): string {
  return new Date(2026, 5, day, hour).toISOString();
}

describe('isTodayTask', () => {
  it('includes manual today, today start, today due and overdue tasks', () => {
    expect(isTodayTask(makeTask({ status: 'today' }), NOW)).toBe(true);
    expect(isTodayTask(makeTask({ startDate: at(15) }), NOW)).toBe(true);
    expect(isTodayTask(makeTask({ dueDate: at(15, 23) }), NOW)).toBe(true);
    expect(isTodayTask(makeTask({ dueDate: at(10) }), NOW)).toBe(true);
  });

  it('excludes tomorrow, completed, cancelled and invalid dates', () => {
    expect(isTodayTask(makeTask({ startDate: at(16) }), NOW)).toBe(false);
    expect(isTodayTask(makeTask({ status: 'done', startDate: at(15) }), NOW)).toBe(false);
    expect(isTodayTask(makeTask({ status: 'cancelled', dueDate: at(10) }), NOW)).toBe(false);
    expect(isTodayTask(makeTask({ startDate: 'not-a-date' }), NOW)).toBe(false);
    expect(isTodayTask(makeTask({ dueDate: 'not-a-date' }), NOW)).toBe(false);
  });

  it('is deterministic for the same task and clock', () => {
    const task = makeTask({ dueDate: at(15, 18) });
    expect(isTodayTask(task, NOW)).toBe(isTodayTask(task, NOW));
  });
});

describe('placement rules', () => {
  it('needs a valid start and scheduled/done status', () => {
    expect(isPlacedTask(makeTask({ status: 'scheduled', startDate: at(15) }))).toBe(true);
    expect(isPlacedTask(makeTask({ status: 'done', startDate: at(15) }))).toBe(true);
    expect(isPlacedTask(makeTask({ status: 'scheduled', startDate: 'bad' }))).toBe(false);
    expect(isPlacedTask(makeTask({ status: 'scheduled', startDate: null }))).toBe(false);
    expect(isPlacedTask(makeTask({ status: 'inbox', startDate: at(15) }))).toBe(false);
  });

  it('calendar data keeps completed items within the project scope', () => {
    const tasks = [
      makeTask({ id: 'a', projectId: 'p1', status: 'scheduled', startDate: at(15) }),
      makeTask({ id: 'b', projectId: 'p1', status: 'done', startDate: at(14) }),
      makeTask({ id: 'c', projectId: 'p2', status: 'scheduled', startDate: at(15) }),
      makeTask({ id: 'd', projectId: 'p1', status: 'inbox', startDate: at(15) })
    ];
    expect(selectCalendarTasks(tasks, 'p1').map((t) => t.id)).toEqual(['a', 'b']);
    expect(selectCalendarTasks(tasks, null)).toHaveLength(3);
  });
});

describe('candidate pool', () => {
  const tasks = [
    makeTask({ id: 'inbox', status: 'inbox' }),
    makeTask({ id: 'next', status: 'next' }),
    makeTask({ id: 'plan', status: 'today' }),
    makeTask({ id: 'overdue', status: 'waiting', dueDate: at(10) }),
    makeTask({ id: 'scheduled', status: 'scheduled', startDate: at(15) }),
    makeTask({ id: 'scheduled-no-start', status: 'scheduled', startDate: null }),
    makeTask({ id: 'done', status: 'done' }),
    makeTask({ id: 'cancelled', status: 'cancelled' })
  ];

  it('all excludes placed, completed and cancelled tasks but keeps overdue', () => {
    expect(selectCandidates(tasks, null, 'all').map((t) => t.id))
      .toEqual(['inbox', 'next', 'plan', 'overdue', 'scheduled-no-start']);
  });

  it('today means manual plan only', () => {
    expect(selectCandidates(tasks, null, 'today').map((t) => t.id)).toEqual(['plan']);
    expect(isCandidateTask(makeTask({ dueDate: at(10) }), 'today')).toBe(false);
  });

  it('inbox and next select their own statuses only', () => {
    expect(selectCandidates(tasks, null, 'inbox').map((t) => t.id)).toEqual(['inbox']);
    expect(selectCandidates(tasks, null, 'next').map((t) => t.id)).toEqual(['next']);
  });

  it('filters by project without removing completion entries from project scope', () => {
    const scoped = [
      makeTask({ id: 'a', projectId: 'p1', status: 'inbox' }),
      makeTask({ id: 'b', projectId: 'p2', status: 'inbox' }),
      makeTask({ id: 'c', projectId: 'p1', status: 'done', startDate: at(15) })
    ];
    expect(selectCandidates(scoped, 'p1', 'all').map((t) => t.id)).toEqual(['a']);
    expect(tasksInProject(scoped, 'p1').map((t) => t.id)).toEqual(['a', 'c']);
  });
});
