import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceStatusRow } from '../repositories/task-source-projection.repository';
import * as repo from '../repositories/task-source-projection.repository';
import {
  buildSourceStatusMap, cloneContent, projectContentWithMap, projectPagesForReadonly
} from '../services/task-source-projection.service';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333333';
const P2 = '44444444-4444-4444-8444-444444444444';

function task(text: string, id: string | null, checked: boolean, children: unknown[] = []) {
  return {
    type: 'taskItem',
    attrs: { checked, ...(id ? { sourceBlockId: id } : {}) },
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }, ...children]
  };
}
function doc(...items: unknown[]) {
  return { type: 'doc', content: [{ type: 'taskList', content: items }] };
}
function textOf(value: any, path: Array<string | number>): unknown {
  return path.reduce((v, k) => v?.[k], value);
}

describe('task source projection', () => {
  it('projects live task completion without mutating the stored body', () => {
    const original = doc(task('会议纪要', A, false), task('本地待办', null, true), task('已删除来源', B, true));
    const statuses = new Map<string, { status: string; deleted: boolean }>([
      [A, { status: 'done', deleted: false }]
    ]);
    const projected = projectContentWithMap(original, statuses, false) as any;
    expect(textOf(projected, ['content', 0, 'content', 0, 'attrs', 'checked'])).toBe(true);
    expect(textOf(projected, ['content', 0, 'content', 1, 'attrs', 'checked'])).toBe(true);
    expect(textOf(projected, ['content', 0, 'content', 2, 'attrs', 'checked'])).toBe(true);
    expect(projected).not.toBe(original);
    expect(textOf(original, ['content', 0, 'content', 0, 'attrs', 'checked'])).toBe(false);
    expect(textOf(projected, ['content', 0, 'content', 0, 'attrs', 'sourceBlockId'])).toBe(A);
  });

  it('reopens a checked note when the live task is not done', () => {
    const statuses = new Map([[A, { status: 'inbox', deleted: false }]]);
    const projected = projectContentWithMap(doc(task('会议纪要', A, true)), statuses, false) as any;
    expect(textOf(projected, ['content', 0, 'content', 0, 'attrs', 'checked'])).toBe(false);
  });

  it('keeps local snapshots for deleted or missing links and strips anchors on copies', () => {
    const statuses = new Map([[B, { status: 'done', deleted: true }]]);
    const projected = projectContentWithMap(doc(task('已删除来源', B, true), task('无关联', A, false)), statuses, true) as any;
    expect(textOf(projected, ['content', 0, 'content', 0, 'attrs', 'checked'])).toBe(true);
    expect(textOf(projected, ['content', 0, 'content', 1, 'attrs', 'checked'])).toBe(false);
    expect(textOf(projected, ['content', 0, 'content', 0, 'attrs', 'sourceBlockId'])).toBeUndefined();
    expect(textOf(projected, ['content', 0, 'content', 1, 'attrs', 'sourceBlockId'])).toBeUndefined();
  });

  it('builds a page → anchor → status map from batch rows', () => {
    const rows: SourceStatusRow[] = [
      { pageId: P1, sourceBlockId: A, taskStatus: 'done', taskDeletedAt: null },
      { pageId: P2, sourceBlockId: A, taskStatus: 'inbox', taskDeletedAt: null }
    ];
    const map = buildSourceStatusMap(rows);
    expect(map.get(P1)?.get(A)?.status).toBe('done');
    expect(map.get(P2)?.get(A)?.status).toBe('inbox');
  });
});

describe('projectPagesForReadonly', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('issues one batched query and keeps pages isolated', async () => {
    const spy = vi.spyOn(repo, 'listSourceStatuses').mockResolvedValue([
      { pageId: P1, sourceBlockId: A, taskStatus: 'done', taskDeletedAt: null },
      { pageId: P2, sourceBlockId: A, taskStatus: 'inbox', taskDeletedAt: null }
    ]);
    const pages = [
      { id: P1, title: '笔记一', contentJson: doc(task('同标题', A, false)) },
      { id: P2, title: '笔记二', contentJson: doc(task('同标题', A, true)) }
    ];
    const projected = await projectPagesForReadonly(pages);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toEqual([P1, P2]);
    expect(textOf(projected[0], ['contentJson', 'content', 0, 'content', 0, 'attrs', 'checked'])).toBe(true);
    expect(textOf(projected[1], ['contentJson', 'content', 0, 'content', 0, 'attrs', 'checked'])).toBe(false);
    expect(projected[0].title).toBe('笔记一');
    expect(textOf(pages[0], ['contentJson', 'content', 0, 'content', 0, 'attrs', 'checked'])).toBe(false);
  });

  it('clones page fields without adding task internals', async () => {
    vi.spyOn(repo, 'listSourceStatuses').mockResolvedValue([]);
    const page = { id: P1, title: '原文', contentJson: doc(task('待办', null, false)), extra: 'keep' };
    const [projected] = await projectPagesForReadonly([page]);
    expect(projected.title).toBe('原文');
    expect((projected as any).extra).toBe('keep');
    expect(JSON.stringify(projected)).not.toContain('taskId');
    expect(cloneContent(page)).not.toBe(page);
  });
});
