import { describe, expect, it } from 'vitest';
import type { Editor } from '@tiptap/react';
import { cursorSource, minimalSnapshotDoc, selectionSource, snapshotText } from './ai-source';
import type { PMNode } from './prosemirror';

function fakeEditor(text: string): Editor {
  const doc = {
    content: { size: text.length },
    textBetween: (from: number, to: number) => text.slice(from, to),
    resolve: (pos: number) => ({
      depth: 0,
      pos,
      parent: { type: { name: 'paragraph' }, textContent: text },
      node: () => ({ type: { name: 'paragraph' } })
    })
  };
  return { state: { doc } } as unknown as Editor;
}

describe('editor AI source building', () => {
  it('keeps only bounded cursor context and removes the slash command', () => {
    const text = `${'前文内容'.repeat(400)}/总结后文`;
    const source = cursorSource(fakeEditor(text), text.indexOf('后文'));
    expect(source.type).toBe('cursor');
    if (source.type !== 'cursor') return;
    expect(source.before).not.toContain('/总结');
    expect(source.before.length).toBeLessThanOrEqual(1400);
    expect(source.after).toContain('后文');
  });

  it('sends only the selection plus small reference context', () => {
    const text = '开头段落。'.repeat(50) + '被选中的两句话。' + '结尾段落。'.repeat(50);
    const from = text.indexOf('被选中');
    const to = from + '被选中的两句话。'.length;
    const source = selectionSource(fakeEditor(text), text.slice(from, to), from, to);
    expect(source.type).toBe('selection');
    if (source.type !== 'selection') return;
    expect(source.text).toBe('被选中的两句话。');
    expect((source.context?.before ?? '').length).toBeLessThanOrEqual(600);
    expect((source.context?.after ?? '').length).toBeLessThanOrEqual(600);
  });

  it('strips binary and empty nodes from snapshots without changing text', () => {
    const doc: PMNode = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '标题' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '' }, { type: 'text', text: '正文' }] },
        { type: 'image', attrs: { alt: '图', src: 'data:image/png;base64,AAAA' } }
      ]
    };
    const minimal = minimalSnapshotDoc(doc);
    expect(JSON.stringify(minimal)).not.toContain('base64');
    expect(snapshotText(minimal)).toContain('标题');
    expect(snapshotText(minimal)).toContain('正文');
    expect(snapshotText(minimal)).toContain('图');
  });
});
