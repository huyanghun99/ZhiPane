import { describe, expect, it } from 'vitest';
import { docToMarkdown } from '../routes/import-export';
import { projectContentWithMap } from '../services/task-source-projection.service';

const A = '11111111-1111-4111-8111-111111111111';

function todo(text: string, checked: boolean, id: string | null = null, children: unknown[] = []) {
  return {
    type: 'taskItem',
    attrs: { checked, ...(id ? { sourceBlockId: id } : {}) },
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }, ...children]
  };
}

describe('docToMarkdown task lists', () => {
  it('writes one checkbox per todo with inline marks and nesting preserved', () => {
    const body = {
      type: 'doc',
      content: [{
        type: 'taskList',
        content: [
          todo('完成草稿', false),
          {
            ...todo('带有 **重点** 的父项', true),
            content: [
              { type: 'paragraph', content: [
                { type: 'text', text: '带有 ' },
                { type: 'text', text: '重点', marks: [{ type: 'bold' }] },
                { type: 'text', text: ' 的父项' }
              ] },
              { type: 'taskList', content: [todo('子任务', false), todo('已完成的子任务', true)] }
            ]
          }
        ]
      }]
    };
    const md = docToMarkdown('笔记', body, '');
    expect(md).toContain('- [ ] 完成草稿');
    expect(md).toContain('- [x] 带有 **重点** 的父项');
    expect(md).toContain('  - [ ] 子任务');
    expect(md).toContain('  - [x] 已完成的子任务');
    expect(md.split('\n').filter((l) => l.includes('- [')).length).toBe(4);
  });

  it('keeps existing block export rules intact', () => {
    const body = {
      type: 'doc',
      content: [
        { type: 'heading', content: [{ type: 'text', text: '章节' }] },
        { type: 'codeBlock', content: [{ type: 'text', text: 'const a = 1;' }] },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '链接', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] }]
        },
        { type: 'table', content: [
          { type: 'tableRow', content: [
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a|b' }] }] }
          ] }
        ] }
      ]
    };
    const md = docToMarkdown('笔记', body, '');
    expect(md).toContain('## 章节');
    expect(md).toContain('```');
    expect(md).toContain('const a = 1;');
    expect(md).toContain('[链接](https://example.com)');
    expect(md).toContain('\\|');
  });

  it('exports the live done state even when the stored checkbox is false', () => {
    const stored = { type: 'doc', content: [{ type: 'taskList', content: [todo('会议纪要', false, A)] }] };
    const projected = projectContentWithMap(stored, new Map([[A, { status: 'done', deleted: false }]]), true);
    const md = docToMarkdown('笔记', projected, '');
    expect(md).toContain('- [x] 会议纪要');
    expect(JSON.stringify(projected)).not.toContain(A);
    expect((stored.content[0] as any).content[0].attrs.checked).toBe(false);
  });
});
