import { describe, expect, it } from 'vitest';
import {
  TaskItemSourceError,
  isUuid,
  parseTaskItemSource
} from '../utils/task-item-source';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function doc(content: unknown[] = []) {
  return { type: 'doc', content };
}
function task(text: string, id: string | null = null, checked = false, children: unknown[] = []) {
  return {
    type: 'taskItem',
    attrs: { checked, ...(id ? { sourceBlockId: id } : {}) },
    content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }, ...children]
  };
}
function nested(...items: unknown[]) {
  return { type: 'taskList', content: items };
}
function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
    throw new Error('expected failure');
  } catch (err) {
    expect(err).toBeInstanceOf(TaskItemSourceError);
    expect((err as TaskItemSourceError).code).toBe(code);
  }
}

describe('parseTaskItemSource', () => {
  it('validates the anchor and the saved document shape', () => {
    expect(isUuid(A)).toBe(true);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid(null)).toBe(false);
    expectCode(() => parseTaskItemSource(doc(), 'bad'), 'invalid_input');
    expectCode(() => parseTaskItemSource({ type: 'paragraph' }, A), 'invalid_input');
    expectCode(() => parseTaskItemSource(null, A), 'invalid_input');
    expectCode(() => parseTaskItemSource(doc(), A), 'source_not_found');
  });

  it('reads only the direct text of the anchored todo', () => {
    const parent = task('整理需求', A, false, [nested(task('子任务 A', B, true), task('子任务 B'))]);
    const parsed = parseTaskItemSource(doc([nested(task('整理需求'), parent)]), A);
    expect(parsed).toEqual({ sourceBlockId: A, title: '整理需求', checked: false });
    const child = parseTaskItemSource(doc([nested(parent)]), B);
    expect(child).toEqual({ sourceBlockId: B, title: '子任务 A', checked: true });
  });

  it('distinguishes identical titles by anchor and rejects duplicate anchors', () => {
    const body = doc([nested(task('同样标题', A), task('同样标题', B))]);
    expect(parseTaskItemSource(body, A).sourceBlockId).toBe(A);
    expect(parseTaskItemSource(body, B).sourceBlockId).toBe(B);
    expectCode(() => parseTaskItemSource(doc([nested(task('标题', A), task('副本', A))]), A), 'duplicate_anchor');
  });

  it('rejects empty and overlong titles', () => {
    expectCode(() => parseTaskItemSource(doc([nested(task('   ', A))]), A), 'invalid_title');
    expectCode(() => parseTaskItemSource(doc([nested(task('x'.repeat(501), A))]), A), 'invalid_title');
  });

  it('ignores a matching attribute on a non-taskItem node', () => {
    const body = doc([{ type: 'paragraph', attrs: { sourceBlockId: A }, content: [{ type: 'text', text: '不是待办' }] }]);
    expectCode(() => parseTaskItemSource(body, A), 'source_not_found');
  });
});
