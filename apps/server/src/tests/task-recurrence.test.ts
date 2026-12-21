import { describe, expect, it } from 'vitest';
import { nextRecurrenceInput } from '../services/task-write.service';

type Row = Parameters<typeof nextRecurrenceInput>[0];

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    workspaceId: '22222222-2222-4222-8222-222222222222',
    createdById: '33333333-3333-4333-8333-333333333333',
    title: '双周回顾',
    notes: null,
    status: 'done',
    priority: 'none',
    projectId: null,
    spaceId: null,
    dueDate: null,
    startDate: new Date('2026-01-01T09:00:00.000Z'),
    endDate: new Date('2026-01-01T09:30:00.000Z'),
    position: 0,
    recurrenceUnit: 'week',
    recurrenceInterval: 2,
    recurrenceEndDate: null,
    progress: 100,
    estimatedDuration: 30,
    context: null,
    tags: [],
    dependencies: [],
    isAllDay: false,
    parentTaskId: null,
    focusSeconds: 0,
    completedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides
  } as unknown as Row;
}

describe('nextRecurrenceInput (server-side recurrence derivation)', () => {
  it('schedules the next instance using recurrenceInterval', () => {
    const next = nextRecurrenceInput(makeRow());
    expect(next).not.toBeNull();
    expect(next!.status).toBe('scheduled');
    expect(next!.startDate).toBe('2026-01-15T09:00:00.000Z');
    expect(next!.endDate).toBe('2026-01-15T09:30:00.000Z');
    expect(next!.parentTaskId).toBe('11111111-1111-4111-8111-111111111111');
    expect(next!.progress).toBe(0);
  });

  it('stops at recurrenceEndDate', () => {
    const next = nextRecurrenceInput(makeRow({ recurrenceEndDate: new Date('2026-01-10T00:00:00.000Z') }));
    expect(next).toBeNull();
  });

  it('treats a missing interval as one period and keeps the existing parent link', () => {
    const next = nextRecurrenceInput(makeRow({
      recurrenceUnit: 'day',
      recurrenceInterval: null,
      parentTaskId: '44444444-4444-4444-8444-444444444444'
    }));
    expect(next!.startDate).toBe('2026-01-02T09:00:00.000Z');
    expect(next!.parentTaskId).toBe('44444444-4444-4444-8444-444444444444');
  });

  it('returns null for a non-recurring task', () => {
    expect(nextRecurrenceInput(makeRow({ recurrenceUnit: null }))).toBeNull();
  });

  it('clamps a Jan 31 monthly recurrence to the last day of February', () => {
    const next = nextRecurrenceInput(makeRow({
      recurrenceUnit: 'month',
      recurrenceInterval: 1,
      startDate: new Date('2026-01-31T09:00:00.000Z'),
      endDate: new Date('2026-01-31T09:30:00.000Z'),
      dueDate: null
    }));
    expect(next).not.toBeNull();
    expect(next!.startDate).toBe('2026-02-28T09:00:00.000Z');
    expect(next!.endDate).toBe('2026-02-28T09:30:00.000Z');
  });

  it('clamps a leap-day yearly recurrence to Feb 28 in a common year', () => {
    const next = nextRecurrenceInput(makeRow({
      recurrenceUnit: 'year',
      recurrenceInterval: 1,
      startDate: new Date('2024-02-29T09:00:00.000Z'),
      endDate: new Date('2024-02-29T09:30:00.000Z'),
      dueDate: null
    }));
    expect(next).not.toBeNull();
    expect(next!.startDate).toBe('2025-02-28T09:00:00.000Z');
    expect(next!.endDate).toBe('2025-02-28T09:30:00.000Z');
  });
});
