import { describe, it, expect } from 'vitest';
import { classifyUrl, isSingleUrl, normalizeHref } from './url';

describe('classifyUrl', () => {
  it('detects image extensions', () => {
    expect(classifyUrl('https://x.com/a.png')).toBe('image');
    expect(classifyUrl('https://x.com/a.JPEG?token=1')).toBe('image');
  });

  it('detects video / audio extensions', () => {
    expect(classifyUrl('https://x.com/a.mp4')).toBe('video');
    expect(classifyUrl('https://x.com/a.mp3')).toBe('audio');
  });

  it('detects embeddable hosts', () => {
    expect(classifyUrl('https://www.youtube.com/watch?v=1')).toBe('embed');
    expect(classifyUrl('https://www.figma.com/file/abc')).toBe('embed');
    expect(classifyUrl('https://bilibili.com/video/1')).toBe('embed');
  });

  it('falls back to link for plain urls', () => {
    expect(classifyUrl('https://example.com/page')).toBe('link');
    expect(classifyUrl('not a url')).toBe('link');
    expect(classifyUrl('https://a.com/a.txt')).toBe('link');
  });
});

describe('isSingleUrl', () => {
  it('true for one url line', () => {
    expect(isSingleUrl('https://x.com/a.png')).toBe(true);
  });
  it('false for multi-line text', () => {
    expect(isSingleUrl('line one\nhttps://x.com')).toBe(false);
  });
  it('false for plain text', () => {
    expect(isSingleUrl('hello world')).toBe(false);
  });
});

describe('normalizeHref', () => {
  it('keeps explicit safe schemes and relative paths', () => {
    expect(normalizeHref('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c');
    expect(normalizeHref('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(normalizeHref('tel:+8613800000000')).toBe('tel:+8613800000000');
    expect(normalizeHref('/docs/intro')).toBe('/docs/intro');
  });

  it('fills in default schemes for common inputs', () => {
    expect(normalizeHref('www.example.com')).toBe('https://www.example.com');
    expect(normalizeHref('example.com/page')).toBe('https://example.com/page');
    expect(normalizeHref('a@example.com')).toBe('mailto:a@example.com');
  });

  it('rejects unsafe or empty targets', () => {
    expect(normalizeHref('javascript:alert(1)')).toBeNull();
    expect(normalizeHref('data:text/html,<script>')).toBeNull();
    expect(normalizeHref('//evil.example.com')).toBeNull();
    expect(normalizeHref('   ')).toBeNull();
  });
});
