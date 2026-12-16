import { createHash } from 'node:crypto';

/**
 * Bump when prompt / extraction logic changes in a way that must invalidate
 * previously processed content. Included in every content dedupe key so a
 * config change reprocesses sources instead of silently reusing stale results.
 */
export const WIKI_PROCESSING_CONFIG_VERSION = 'wiki-processing-v2';

/** Normalize only irrelevant differences; keep numbers, negation, versions,
 *  dates and paragraph structure intact. */
export function normalizeSourceText(title: string, text: string): string {
  return `${title}\n${text}`
    .replace(/\r\n?/g, '\n')
    .normalize('NFKC')
    .replace(/[\t ]+/g, ' ')
    .trim();
}

export function contentFingerprint(title: string, text: string): string {
  return createHash('sha256').update(normalizeSourceText(title, text)).digest('hex');
}

/**
 * Scope-aware dedupe key for page processing. Same content in the same
 * workspace/space under the same processing config maps to one job.
 */
export function pageProcessDedupeKey(input: {
  workspaceId: string;
  spaceId: string;
  title: string;
  textContent: string;
}): string {
  return `content:${input.workspaceId}:${input.spaceId}:${WIKI_PROCESSING_CONFIG_VERSION}:${contentFingerprint(input.title, input.textContent)}`;
}
