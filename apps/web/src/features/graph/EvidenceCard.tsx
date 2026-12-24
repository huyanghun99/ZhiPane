import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { patch, post } from '../../api';
import { Check, ExternalLink, X } from 'lucide-react';
import { type GEdge, RELATION_LABEL, STATUS_LABEL } from './types';
import {
  describeEvidence, initEdgeDraft, setDraftConfidence, setDraftRelation, syncDraftFromEdge
} from './evidence';

type Action =
  | { kind: 'save'; edgeId: string; relationType: string; confidence: number }
  | { kind: 'accept'; edgeId: string }
  | { kind: 'reject'; edgeId: string };

interface EvidenceCardProps {
  edge: GEdge;
  spaceId: string;
  sourceLabel: string;
  targetLabel: string;
  canEdit: boolean;
  onOpenPage: (id: string, chunkId?: string) => void;
  onClose: () => void;
}

export function EvidenceCard({
  edge, spaceId, sourceLabel, targetLabel, canEdit, onOpenPage, onClose
}: EvidenceCardProps) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(() => initEdgeDraft(edge));
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // Background refetch only syncs fields the user has not edited.
  useEffect(() => {
    setDraft((cur) => syncDraftFromEdge(cur, edge));
  }, [edge.relationType, edge.confidence, edge.id]);

  const action = useMutation<unknown, Error, Action>({
    mutationFn: (a) => {
      if (a.kind === 'save') {
        return patch(`/api/graph/edges/${a.edgeId}`, { relationType: a.relationType, confidence: a.confidence });
      }
      if (a.kind === 'accept') return post(`/api/graph/edges/${a.edgeId}/accept`, {});
      return post(`/api/graph/edges/${a.edgeId}/reject`, {});
    },
    onSuccess: (_res, vars) => {
      if (vars.edgeId !== edge.id) return;
      qc.invalidateQueries({ queryKey: ['graph', spaceId] });
      if (vars.kind === 'reject') { onClose(); return; }
      setFeedback({ kind: 'ok', text: vars.kind === 'accept' ? '已确认这条关系' : '已保存关系修改' });
      if (vars.kind === 'save') setDraft((d) => ({ ...d, dirty: { relationType: false, confidence: false } }));
    },
    onError: (err, vars) => {
      if (vars.edgeId !== edge.id) return;
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : '操作失败，草稿已保留' });
    }
  });

  const busy = action.isPending;
  const summary = describeEvidence(edge, sourceLabel, targetLabel);
  const evidenceEntries = Object.entries(edge.evidence ?? {});

  return (
    <aside className="evidence-card graph-detail">
      <header className="evidence-head">
        <b>关系证据</b>
        <button className="icon-btn" title="关闭详情" onClick={onClose}><X size={15} /></button>
      </header>
      <div className="evidence-body">
        <div className="evidence-rel">
          <span className="ev-node" title={sourceLabel}>{sourceLabel}</span>
          <span className={`ev-arrow status-${edge.status}`}>
            {RELATION_LABEL[edge.relationType] ?? edge.relationType}
          </span>
          <span className="ev-node" title={targetLabel}>{targetLabel}</span>
        </div>

        <div className="ev-field">
          <label>状态</label>
          <span className={`tag status-${edge.status}`}>{STATUS_LABEL[edge.status] ?? edge.status}</span>
        </div>

        <div className="ev-field">
          <label>这条关系为什么存在</label>
          <p className="ev-summary">{summary.headline}</p>
          {summary.sources.length > 0 ? (
            <div className="ev-sources">
              {summary.sources.map((s) => (
                <button
                  key={`${s.pageId}:${s.chunkId ?? ''}`}
                  className="src-chip"
                  title={s.chunkId ? `定位到原文片段 ${s.chunkId}` : '打开来源笔记（无可定位片段）'}
                  onClick={() => onOpenPage(s.pageId, s.chunkId)}
                >
                  <ExternalLink size={12} />
                  {s.label || '打开来源'}
                  {s.chunkId && <span className="muted small">片段</span>}
                </button>
              ))}
            </div>
          ) : (
            <p className="muted small">无可定位的来源片段；只能查看关系说明，不能跳转到原文。</p>
          )}
        </div>

        {canEdit && (
          <div className="ev-field">
            <label htmlFor="graph-relation-type">关系类型</label>
            <select
              id="graph-relation-type"
              value={draft.relationType}
              disabled={busy}
              onChange={(e) => setDraft((d) => setDraftRelation(d, e.target.value))}
            >
              {Object.entries(RELATION_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
        )}

        {feedback && (
          <div className={`graph-feedback ${feedback.kind}`} role="status">{feedback.text}</div>
        )}

        <details className="ev-technical">
          <summary>技术详情（原始证据与信号分数）</summary>
          <div className="ev-field">
            <label>规则 / 模型信号：{draft.confidence}%</label>
            {canEdit && (
              <input
                type="range" min={0} max={100} value={draft.confidence} disabled={busy}
                onChange={(e) => setDraft((d) => setDraftConfidence(d, Number(e.target.value)))}
              />
            )}
            <p className="muted small">该分数来自规则或模型信号，非经过校准的概率。</p>
          </div>
          {evidenceEntries.length === 0 ? (
            <p className="muted small">（无结构化证据）</p>
          ) : (
            <div className="ev-raw">
              {evidenceEntries.map(([k, v]) => (
                <div className="ev-row" key={k}>
                  <span className="ev-key">{k}</span>
                  <span className="ev-val">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
                </div>
              ))}
            </div>
          )}
        </details>
      </div>

      {canEdit ? (
        <footer className="evidence-actions">
          <button
            className="ghost sm" disabled={busy || (!draft.dirty.relationType && !draft.dirty.confidence)}
            onClick={() => action.mutate({ kind: 'save', edgeId: edge.id, ...draft })}
          ><Check size={14} /> 保存</button>
          <div className="spacer" />
          <button className="ghost danger sm" disabled={busy} onClick={() => action.mutate({ kind: 'reject', edgeId: edge.id })}>
            <X size={14} /> 拒绝
          </button>
          <button className="primary sm" disabled={busy || edge.status === 'confirmed'} onClick={() => action.mutate({ kind: 'accept', edgeId: edge.id })}>
            <Check size={14} /> 确认
          </button>
        </footer>
      ) : (
        <footer className="evidence-actions"><span className="muted small">只读视图 · 无编辑权限</span></footer>
      )}
    </aside>
  );
}
