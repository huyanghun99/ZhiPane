import { describe, expect, it } from 'vitest';
import {
  clampHtmlBlockHeight, extractHtmlText, extractHtmlTitle,
  hasExternalResources, htmlByteSize
} from './htmlText';

describe('htmlText', () => {
  it('extracts <title> then falls back to the first <h1>', () => {
    expect(extractHtmlTitle('<html><head><title>年度报表</title></head><body><h1>概览</h1></body></html>')).toBe('年度报表');
    expect(extractHtmlTitle('<body><h1>  项目  <em>总览</em>  </h1></body>')).toBe('项目 总览');
  });

  it('strips script/style/svg noise and collapses whitespace', () => {
    const html = `<html><head><style>.x{color:red}</style></head><body>
      <script>console.log('secret-token')</script>
      <svg><text>svg-label</text></svg>
      <h1>数据概览</h1>
      <p>本月  新增 <b>12</b> 条</p>
    </body></html>`;
    const text = extractHtmlText(html);
    expect(text).toContain('数据概览');
    expect(text).toContain('本月 新增 12 条');
    expect(text).not.toContain('secret-token');
    expect(text).not.toContain('svg-label');
    expect(text).not.toContain('color:red');
  });

  it('handles empty and malformed HTML without throwing', () => {
    expect(extractHtmlText('')).toBe('');
    expect(extractHtmlTitle('')).toBe('');
    expect(extractHtmlText('<div>未完成')).toContain('未完成');
    expect(extractHtmlTitle('<div>未完成')).toBe('');
  });

  it('reports external resources and byte size', () => {
    expect(hasExternalResources('<script src="https://cdn.example.com/a.js"></script>')).toBe(true);
    expect(hasExternalResources('<link href="http://cdn.example.com/a.css" rel="stylesheet"/>')).toBe(true);
    expect(hasExternalResources('<style>body{color:red}</style>')).toBe(false);
    expect(htmlByteSize('中文')).toBe(6);
  });

  it('clamps preview height to the allowed range', () => {
    expect(clampHtmlBlockHeight(50)).toBe(200);
    expect(clampHtmlBlockHeight(9999)).toBe(1600);
    expect(clampHtmlBlockHeight('nope')).toBe(480);
    expect(clampHtmlBlockHeight(640)).toBe(640);
  });
});
