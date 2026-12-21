import { describe, expect, it } from 'vitest';
import { chunkText, tokenizeChineseFriendly } from '../utils/text';

describe('text utilities', () => {
  it('tokenizes Chinese with ngrams for simple tsvector search', () => {
    const out = tokenizeChineseFriendly('员工手册 AI Knowledge');
    expect(out).toContain('员工');
    expect(out).toContain('工手');
    expect(out).toContain('员工手');
    expect(out).toContain('ai');
  });

  it('chunks text with overlap', () => {
    const chunks = chunkText('a'.repeat(2000), 800, 150);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0].length).toBe(800);
  });

  it('splits long Chinese paragraphs at sentence punctuation without spaces', () => {
    const text = '第一句内容。'.repeat(200);
    const chunks = chunkText(text, 120, 0);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].endsWith('。')).toBe(true);
  });
});
