/** Safe text utilities for AI-generated single-file HTML blocks.
 *
 * `DOMParser` parses markup without executing scripts or loading external
 * resources. A regex fallback keeps the helpers usable in Node/Vitest where
 * no DOM implementation is installed.
 */

const NOISE = /<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi;

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function fallbackDocument(html: string) {
  const withoutNoise = html.replace(NOISE, ' ');
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] ?? '';
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(withoutNoise)?.[1] ?? '';
  const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(withoutNoise)?.[1] ?? withoutNoise;
  return {
    title: collapse(title.replace(/<[^>]*>/g, '')),
    h1: collapse(h1.replace(/<[^>]*>/g, '')),
    text: collapse(body.replace(/<[^>]*>/g, ' '))
  };
}

export function extractHtmlTitle(html: string): string {
  if (!html) return '';
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script, style, noscript, template, svg').forEach((el) => el.remove());
    const title = collapse(doc.querySelector('title')?.textContent ?? '');
    if (title) return title;
    return collapse(doc.querySelector('h1')?.textContent ?? '');
  }
  const fallback = fallbackDocument(html);
  return fallback.title || fallback.h1;
}

export function extractHtmlText(html: string): string {
  if (!html) return '';
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script, style, noscript, template, svg').forEach((el) => el.remove());
    return collapse(doc.body?.textContent ?? '');
  }
  return fallbackDocument(html).text;
}

/** Rough byte size for the UI badge; matches TextEncoder for UTF-8 content. */
export const HTML_BLOCK_MAX_BYTES = 1 * 1024 * 1024;
export const HTML_BLOCK_MIN_HEIGHT = 200;
export const HTML_BLOCK_MAX_HEIGHT = 1600;

export function clampHtmlBlockHeight(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 480;
  return Math.min(HTML_BLOCK_MAX_HEIGHT, Math.max(HTML_BLOCK_MIN_HEIGHT, Math.round(n)));
}

export function htmlByteSize(html: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(html).length;
  return unescape(encodeURIComponent(html)).length;
}

/** External <script src> / <link href> hints shown as a lightweight badge. */
export function hasExternalResources(html: string): boolean {
  return /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(html)
    || /<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i.test(html);
}
