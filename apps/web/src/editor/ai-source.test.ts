import { describe, expect, it } from 'vitest';
import type { Editor } from '@tiptap/react';
import { Node, Schema } from '@tiptap/pm/model';
import {
  cursorSource, headingPathAt, minimalSnapshotDoc, plainTextContent,
  selectionSource, snapshotText, textToParagraphs
} from './ai-source';
import type { PMNode } from './prosemirror';

const headingSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', attrs: { level: { default: 1 } }, content: 'inline*' },
    text: { group: 'inline' }
  },
  marks: {}
});

function realEditor(json: PMNode): { editor: Editor; doc: Node } {
  const doc = Node.fromJSON(headingSchema, json);
  return { editor: { state: { doc } } as unknown as Editor, doc };
}

/** Position of the first character inside the nth top-level block. */
function blockPos(doc: Node, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos + 1;
}

function heading(level: number, text: string): PMNode {
  return { type: 'heading', attrs: { level }, content: [{ type: 'text', text }] };
}

function paragraph(text: string): PMNode {
  return { type: 'paragraph', content: [{ type: 'text', text }] };
}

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

  it('reads the heading path from sibling blocks of a real ProseMirror document', () => {
    const { editor, doc } = realEditor({
      type: 'doc',
      content: [heading(2, '标题'), paragraph('正文段落')]
    });
    expect(headingPathAt(editor, blockPos(doc, 1))).toEqual(['标题']);
    const source = selectionSource(editor, '正文段落', blockPos(doc, 1), blockPos(doc, 1) + 4);
    expect(source.type === 'selection' && source.context?.headingPath).toEqual(['标题']);
  });

  it('keeps the nearest heading stack and replaces superseded levels', () => {
    const { editor, doc } = realEditor({
      type: 'doc',
      content: [
        heading(1, '总览'), heading(2, '标题'), heading(3, '细节'),
        paragraph('正文'), heading(2, '新标题'), paragraph('另一段')
      ]
    });
    expect(headingPathAt(editor, blockPos(doc, 3))).toEqual(['总览', '标题', '细节']);
    expect(headingPathAt(editor, blockPos(doc, 5))).toEqual(['总览', '新标题']);
  });

  it('never leaks cursor-after text into a slash-only continuation source', () => {
    const { editor, doc } = realEditor({
      type: 'doc',
      content: [heading(2, '标题'), paragraph('/续写后文')]
    });
    const at = blockPos(doc, 1) + '/续写'.length;
    const source = cursorSource(editor, at);
    expect(source.type).toBe('cursor');
    if (source.type !== 'cursor') return;
    expect(source.before).not.toContain('后文');
    expect(source.after).toContain('后文');
    expect(source.headingPath).toEqual(['标题']);
  });

  it('does not truncate slash-like paths or URLs when stripping the command', () => {
    const text = '参考 https://example.com// 继续写/续写';
    const source = cursorSource(fakeEditor(text), text.indexOf('继续写/续写'));
    expect(source.type).toBe('cursor');
    if (source.type !== 'cursor') return;
    expect(source.before).toContain('https://example.com//');
    expect(source.before).not.toContain('/续写');
  });

  it('converts HTML-looking AI output into plain text nodes with hardBreaks', () => {
    const result = plainTextContent('<div data-type="html-block" data-html="<script>alert(1)</script>">\nArray<string>\nline2');
    expect(result).toEqual([
      { type: 'text', text: '<div data-type="html-block" data-html="<script>alert(1)</script>">' },
      { type: 'hardBreak' },
      { type: 'text', text: 'Array<string>' },
      { type: 'hardBreak' },
      { type: 'text', text: 'line2' }
    ]);
    expect(plainTextContent('单行')).toEqual([{ type: 'text', text: '单行' }]);
    expect(textToParagraphs('第一段\n续行\n\n第二段')).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: '第一段' }, { type: 'hardBreak' }, { type: 'text', text: '续行' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '第二段' }] }
    ]);
  });
});
