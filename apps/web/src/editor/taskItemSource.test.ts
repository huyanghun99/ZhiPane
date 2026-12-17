import { describe, expect, it } from 'vitest';
import type { PMNode } from './prosemirror';
import { parseSourceBlockId, renderSourceBlockId, SOURCE_BLOCK_ID_ATTR, SOURCE_BLOCK_ID_HTML_ATTR } from './LinkedTaskItem';
import {
  clearCopiedTaskAnchors,
  collectSourceBlockIds,
  createSourceBlockId,
  findDuplicateSourceIds,
  findTaskItemBySourceId,
  getDirectTaskText,
  getSourceBlockId,
  isSourceIdUnique
} from './taskItemSource';

function task(text: string, id: string | null = null, children: PMNode[] = []): PMNode {
  const attrs: Record<string, unknown> = { checked: false };
  if (id) attrs[SOURCE_BLOCK_ID_ATTR] = id;
  return {
    type: 'taskItem',
    attrs,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }, ...children]
  };
}

const doc = (...items: PMNode[]): PMNode => ({ type: 'doc', content: [{ type: 'taskList', content: items }] });

describe('source anchor serialization', () => {
  it('round-trips through the data-source-block-id HTML attribute', () => {
    const el = { getAttribute: (name: string) => name === SOURCE_BLOCK_ID_HTML_ATTR ? '  anchor-1  ' : null };
    expect(parseSourceBlockId(el)).toBe('anchor-1');
    expect(parseSourceBlockId({ getAttribute: () => null })).toBeNull();
    expect(renderSourceBlockId({ [SOURCE_BLOCK_ID_ATTR]: 'anchor-1' })).toEqual({
      [SOURCE_BLOCK_ID_HTML_ATTR]: 'anchor-1'
    });
    expect(renderSourceBlockId({ [SOURCE_BLOCK_ID_ATTR]: null })).toEqual({});
    expect(renderSourceBlockId({})).toEqual({});
  });

  it('generates an anchor only on explicit request', () => {
    const a = createSourceBlockId();
    const b = createSourceBlockId();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });
});

describe('taskItemSource helpers', () => {
  const parent = task('撰写会议纪要', 'parent-1', [
    { type: 'taskList', content: [task('补充预算', 'child-1'), task('发送邮件', 'child-2')] }
  ]);
  const sameTitle = task('撰写会议纪要', 'parent-2');
  const root = doc(parent, sameTitle);

  it('finds nodes by anchor, not by title', () => {
    expect(getDirectTaskText(findTaskItemBySourceId(root, 'parent-2')!)).toBe('撰写会议纪要');
    expect(getSourceBlockId(findTaskItemBySourceId(root, 'parent-1')!)).toBe('parent-1');
    expect(findTaskItemBySourceId(root, 'missing')).toBeNull();
    expect(findTaskItemBySourceId(root, '')).toBeNull();
  });

  it('finds nested anchors and detects duplicates anywhere in the tree', () => {
    expect(getDirectTaskText(findTaskItemBySourceId(root, 'child-2')!)).toBe('发送邮件');
    expect(collectSourceBlockIds(root)).toEqual(['parent-1', 'child-1', 'child-2', 'parent-2']);
    const duplicated = doc(parent, task('另一个', 'child-1'));
    expect(findDuplicateSourceIds(duplicated)).toEqual(['child-1']);
    expect(findDuplicateSourceIds(root)).toEqual([]);
  });

  it('reads only the direct text of the todo', () => {
    expect(getDirectTaskText(parent)).toBe('撰写会议纪要');
    expect(getDirectTaskText(task('  多行  ', null, [
      { type: 'taskList', content: [task('子待办', 'child-3')] }
    ]))).toBe('多行');
    expect(getDirectTaskText({ type: 'paragraph' })).toBe('');
  });

  it('clears copied anchors recursively without mutating the original', () => {
    const copy = clearCopiedTaskAnchors(root);
    expect(collectSourceBlockIds(copy)).toEqual([]);
    expect(copy.content![0].content![0].attrs?.[SOURCE_BLOCK_ID_ATTR]).toBeNull();
    expect(collectSourceBlockIds(root)).toEqual(['parent-1', 'child-1', 'child-2', 'parent-2']);
    expect(copy).not.toBe(root);
    expect(findTaskItemBySourceId(copy, 'parent-1')).toBeNull();
  });

  it('rejects anchors that are duplicated on the same page', () => {
    expect(isSourceIdUnique(root, 'parent-1')).toBe(true);
    expect(isSourceIdUnique(doc(parent, task('副本', 'parent-1')), 'parent-1')).toBe(false);
    expect(isSourceIdUnique(root, 'child-1')).toBe(true);
    expect(isSourceIdUnique(root, '')).toBe(false);
  });
});
