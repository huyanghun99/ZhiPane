import { describe, expect, it } from 'vitest';
import type { Task } from './api';
import { buildCopyPatch, buildMovePatch, canScheduleTask } from './calendarTaskPatch';

const START = new Date(2026, 5, 15, 9, 0);

function task(overrides: Partial<Task> = {}): Task {
  return { id: 't1', workspaceId: 'w1', status: 'inbox', progress: 0, estimatedDuration: 30, title: '任务', ...overrides } as Task;
}

describe('buildMovePatch', () => {
  it('schedules a normal task without resetting its progress', () => {
    const patch = buildMovePatch(task({ status: 'next', progress: 50 }), START, 30);
    expect(patch.status).toBe('scheduled');
    expect(patch.progress).toBeUndefined();
    expect(new Date(patch.startDate!).getTime()).toBe(START.getTime());
    expect(new Date(patch.endDate!).getTime() - START.getTime()).toBe(30 * 60_000);
  });

  it('keeps a completed event done and does not touch completion fields', () => {
    const completed = task({ status: 'done', progress: 100, completedAt: '2026-06-01T10:00:00.000Z' });
    const patch = buildMovePatch(completed, START, 45);
    expect(patch.status).toBeUndefined();
    expect(patch.progress).toBeUndefined();
    expect(patch.completedAt).toBeUndefined();
  });

  it('falls back to the task estimate when no explicit duration is given', () => {
    const patch = buildMovePatch(task({ estimatedDuration: 30 }), START, 0);
    expect(new Date(patch.endDate!).getTime() - START.getTime()).toBe(30 * 60_000);
  });
});

describe('buildCopyPatch', () => {
  it('creates a fresh scheduled task without the source anchor', () => {
    const source = task({ id: 'src', parentTaskId: 'origin', status: 'done', progress: 100 });
    const patch = buildCopyPatch(source, START, 30);
    expect(patch.status).toBe('scheduled');
    expect(patch.progress).toBe(0);
    expect(patch.parentTaskId).toBeUndefined();
    expect(patch.id).toBeUndefined();
    expect(patch.estimatedDuration).toBe(30);
  });
});

describe('canScheduleTask', () => {
  it('rejects cancelled or cross-workspace stale drag data', () => {
    expect(canScheduleTask(task({ status: 'cancelled' }), 'w1')).toBe(false);
    expect(canScheduleTask(task({ workspaceId: 'w2' }), 'w1')).toBe(false);
    expect(canScheduleTask(task({ status: 'inbox' }), 'w1')).toBe(true);
    expect(canScheduleTask(task({ status: 'inbox' }))).toBe(true);
  });
});
