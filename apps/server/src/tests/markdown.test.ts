import { describe, expect, it } from 'vitest';
import { docToPlainText, markdownToProseMirror } from '../utils/markdown';
import { docToMarkdown } from '../routes/import-export';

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

  it('parses inline bold / italic / code / link into ProseMirror marks', () => {
    const doc = markdownToProseMirror('这是 **加粗** 与 *斜体* 和 `代码`，见 [文档](https://example.com)。');
    const p = doc.content[0] as any;
    expect(p.content.map((n: any) => n.text).join('')).toBe('这是 加粗 与 斜体 和 代码，见 文档。');
    expect(p.content.find((n: any) => n.marks?.some((m: any) => m.type === 'bold'))?.text).toBe('加粗');
    expect(p.content.find((n: any) => n.marks?.some((m: any) => m.type === 'italic'))?.text).toBe('斜体');
    expect(p.content.find((n: any) => n.marks?.some((m: any) => m.type === 'code'))?.text).toBe('代码');
    expect(p.content.find((n: any) => n.marks?.some((m: any) => m.type === 'link'))?.marks[0].attrs.href).toBe('https://example.com');
  });

  it('parses inline marks inside headings, list items and table cells', () => {
    const doc = markdownToProseMirror([
      '## 标题 **加粗**',
      '',
      '- 项目 **加粗**',
      '',
      '| 列A | 列B |',
      '| --- | --- |',
      '| *斜体* | 普通 |'
    ].join('\n'));
    const heading = doc.content[0] as any;
    expect(heading.content.find((n: any) => n.marks?.some((m: any) => m.type === 'bold'))?.text).toBe('加粗');
    const item = (doc.content[1] as any).content[0].content[0];
    expect(item.content.find((n: any) => n.marks?.some((m: any) => m.type === 'bold'))?.text).toBe('加粗');
    const cellText = (doc.content[2] as any).content[1].content[0].content[0].content[0];
    expect(cellText.marks[0].type).toBe('italic');
    expect(cellText.text).toBe('斜体');
  });

  it('extracts plain text without Markdown markers', () => {
    const doc = markdownToProseMirror('# 标题\n\n**加粗** 文本');
    expect(docToPlainText(doc)).toBe('标题\n\n加粗 文本');
  });

  it('converts html fences into htmlBlock nodes using the preceding title comment', () => {
    const doc = markdownToProseMirror([
      '<!-- 季度图表 -->',
      '```html',
      '<h1>营收</h1><p>100 万</p>',
      '```',
      '',
      '正文'
    ].join('\n'));

    expect(doc.content.map((n: any) => n.type)).toEqual(['htmlBlock', 'paragraph']);
    const block = doc.content[0] as any;
    expect(block.attrs.title).toBe('季度图表');
    expect(block.attrs.html).toBe('<h1>营收</h1><p>100 万</p>');
    expect(block.attrs.height).toBe(480);
    expect(block.attrs.filename).toBeNull();
    expect(block.attrs.id).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('infers htmlBlock titles and keeps non-html fences as code blocks', () => {
    const doc = markdownToProseMirror([
      '```HTML',
      '<title>站点概览</title><p>内容</p>',
      '```',
      '',
      '```js',
      'const a = 1;',
      '```'
    ].join('\n'));

    expect(doc.content.map((n: any) => n.type)).toEqual(['htmlBlock', 'codeBlock']);
    expect((doc.content[0] as any).attrs.title).toBe('站点概览');
    expect((doc.content[1] as any).attrs.language).toBe('js');
  });
});

describe('docToMarkdown htmlBlock', () => {
  it('emits an html code fence with the block title instead of dropping the node', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '正文' }] },
        {
          type: 'htmlBlock',
          attrs: { title: '季度图表', html: '<h1>营收</h1><p>100</p>', height: 480 }
        }
      ]
    };
    const md = docToMarkdown('测试页', doc, '正文 营收 100');
    expect(md).toContain('<!-- 季度图表 -->');
    expect(md).toContain('```html');
    expect(md).toContain('<h1>营收</h1>');
    expect(md).toContain('正文');

    const roundTrip = markdownToProseMirror(md);
    expect(roundTrip.content.map((n: any) => n.type)).toEqual(['heading', 'paragraph', 'htmlBlock']);
    expect((roundTrip.content[2] as any).attrs.title).toBe('季度图表');
    expect((roundTrip.content[2] as any).attrs.html).toContain('<h1>营收</h1>');
  });
});
