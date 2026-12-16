import { describe, expect, it } from 'vitest';
import { countWords, extractText, sanitizeProseMirrorDoc, type PMNode } from './prosemirror';

describe('extractText', () => {
  it('extracts plain text from a ProseMirror doc', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '标题' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '这是关于机器学习的笔记。' }] }
      ]
    };
    const text = extractText(doc);
    expect(text).toContain('标题');
    expect(text).toContain('这是关于机器学习的笔记。');
  });

  it('returns empty string for empty doc', () => {
    expect(extractText({ type: 'doc', content: [{ type: 'paragraph' }] })).toBe('');
    expect(extractText(null)).toBe('');
  });

  it('separates block nodes with newlines', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '第一段' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '第二段' }] }
      ]
    };
    expect(extractText(doc)).toBe('第一段\n第二段');
  });

  it('extracts title and body text from htmlBlock attrs', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '前文' }] },
        {
          type: 'htmlBlock',
          attrs: {
            title: '数据概览',
            html: '<html><head><style>.x{color:red}</style></head><body><script>hidden()</script><p>本月新增 12 条</p><svg><text>noise</text></svg></body></html>',
            height: 480
          }
        },
        { type: 'paragraph', content: [{ type: 'text', text: '后文' }] }
      ]
    };
    const text = extractText(doc);
    expect(text).toContain('数据概览');
    expect(text).toContain('本月新增 12 条');
    expect(text).not.toContain('hidden()');
    expect(text).not.toContain('noise');
    expect(text).not.toContain('color:red');
    expect(text.indexOf('数据概览')).toBeLessThan(text.indexOf('本月新增 12 条'));
  });
});

describe('sanitizeProseMirrorDoc', () => {
  it('drops empty text nodes produced by imported Markdown tables', () => {
    const doc: PMNode = {
      type: 'doc',
      content: [
        { type: 'table', content: [
          { type: 'tableRow', content: [
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '' }] }] },
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '推广目标' }] }] }
          ] }
        ] },
        { type: 'paragraph', content: [{ type: 'text', text: '正文' }] }
      ]
    };
    const clean = sanitizeProseMirrorDoc(doc);
    const emptyCell = clean.content?.[0]?.content?.[0]?.content?.[0]?.content?.[0];
    expect(emptyCell?.content).toEqual([]);
    expect(extractText(clean)).toContain('推广目标');
    expect(extractText(clean)).toContain('正文');
    expect(clean).not.toBe(doc);
  });

  it('leaves a valid document unchanged', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '你好' }] }] };
    expect(sanitizeProseMirrorDoc(doc)).toEqual(doc);
  });
});

describe('countWords', () => {
  it('counts CJK characters individually', () => {
    expect(countWords('机器学习')).toBe(4);
  });

  it('counts latin words by group', () => {
    expect(countWords('hello world foo')).toBe(3);
  });

  it('mixes cjk and latin', () => {
    expect(countWords('学习 machine learning')).toBe(4);
  });

  it('returns 0 for empty', () => {
    expect(countWords('')).toBe(0);
  });
});
