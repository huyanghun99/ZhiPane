import { describe, expect, it } from 'vitest';
import { markdownToProseMirror } from '../utils/markdown';

describe('markdownToProseMirror', () => {
  it('converts GFM tables into editor table nodes', () => {
    const doc = markdownToProseMirror([
      '# 标题',
      '',
      '| 列A | 列B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '| 3 | 4 |',
      '',
      '- 项目一',
      '',
      '```js',
      'const a = 1;',
      '```'
    ].join('\n'));

    expect(doc.type).toBe('doc');
    expect(doc.content.map((n: any) => n.type)).toEqual(['heading', 'table', 'bulletList', 'codeBlock']);

    const table = doc.content[1] as any;
    expect(table.content).toHaveLength(3);
    expect(table.content[0].content.map((c: any) => c.type)).toEqual(['tableHeader', 'tableHeader']);
    expect(table.content[1].content.map((c: any) => c.type)).toEqual(['tableCell', 'tableCell']);
    expect(table.content[0].content[0].content[0].content[0].text).toBe('列A');
    expect(table.content[2].content[1].content[0].content[0].text).toBe('4');
  });

  it('keeps plain paragraphs and blockquotes', () => {
    const doc = markdownToProseMirror('第一段\n继续\n\n> 引用内容');
    expect(doc.content.map((n: any) => n.type)).toEqual(['paragraph', 'blockquote']);
    expect((doc.content[0] as any).content[0].text).toBe('第一段\n继续');
  });
});
