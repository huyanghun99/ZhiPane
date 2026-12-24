import type { GEdge } from './types';

export interface EvidenceSource {
  pageId: string;
  chunkId?: string;
  label?: string;
}

export interface EvidenceSummary {
  headline: string;
  sources: EvidenceSource[];
  hasRaw: boolean;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string');
}

/** Turn structured evidence into a human-readable explanation + clickable sources. */
export function describeEvidence(edge: GEdge, sourceLabel: string, targetLabel: string): EvidenceSummary {
  const ev = edge.evidence ?? {};
  const sources: EvidenceSource[] = [];
  const seen = new Set<string>();
  const add = (pageId: unknown, chunkId?: unknown, label?: unknown) => {
    if (typeof pageId !== 'string' || !pageId) return;
    const key = `${pageId}:${typeof chunkId === 'string' ? chunkId : ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    sources.push({
      pageId,
      chunkId: typeof chunkId === 'string' ? chunkId : undefined,
      label: typeof label === 'string' ? label : undefined
    });
  };

  if (Array.isArray(ev.citations)) {
    for (const c of ev.citations) {
      if (c && typeof c === 'object') {
        const o = c as Record<string, unknown>;
        add(o.pageId, o.chunkId, o.title);
      }
    }
  }
  if (Array.isArray(ev.sharedPages)) {
    for (const p of asStringArray(ev.sharedPages)) add(p);
  }
  if (typeof ev.pageId === 'string') add(ev.pageId, ev.chunkId);

  let headline = '';
  if (typeof ev.reason === 'string' && ev.reason) headline = ev.reason;
  else if (ev.source === 'shared-evidence') headline = `共同引用了 ${asStringArray(ev.sharedPages).length} 篇笔记`;
  else if (ev.source === 'topic-synthesis-v2') headline = `主题「${typeof ev.topicTitle === 'string' ? ev.topicTitle : sourceLabel}」引用了 ${String(ev.citedPages ?? 0)} 篇笔记`;
  else if (typeof ev.generatedFrom === 'string' && ev.generatedFrom) headline = `由「${ev.generatedFrom}」提炼`;
  else if (sources.length > 0) headline = `关联到 ${sources.length} 处来源`;
  else headline = `「${sourceLabel}」与「${targetLabel}」之间存在${edge.relationType}关系`;

  return { headline, sources, hasRaw: Object.keys(ev).length > 0 };
}

export interface EdgeDraft {
  relationType: string;
  confidence: number;
  dirty: { relationType: boolean; confidence: boolean };
}

/** Each edge starts with a fresh draft; switching edges never carries values over. */
export function initEdgeDraft(edge: GEdge): EdgeDraft {
  return {
    relationType: edge.relationType,
    confidence: edge.confidence,
    dirty: { relationType: false, confidence: false }
  };
}

export function setDraftRelation(draft: EdgeDraft, relationType: string): EdgeDraft {
  return { ...draft, relationType, dirty: { ...draft.dirty, relationType: true } };
}

export function setDraftConfidence(draft: EdgeDraft, confidence: number): EdgeDraft {
  return { ...draft, confidence, dirty: { ...draft.dirty, confidence: true } };
}

/** Merge a refreshed edge into a local draft without touching modified fields. */
export function syncDraftFromEdge(draft: EdgeDraft, edge: GEdge): EdgeDraft {
  return {
    ...draft,
    relationType: draft.dirty.relationType ? draft.relationType : edge.relationType,
    confidence: draft.dirty.confidence ? draft.confidence : edge.confidence
  };
}
