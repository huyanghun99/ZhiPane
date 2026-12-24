import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, CornerDownLeft, Loader2, RotateCw, Sparkles, X } from 'lucide-react';
import type { AiTransformErrorCode, AiTransformSource, AiTransformEvent, AiTransformStats } from '@zhipane/shared';
import { ApiError, aiErrorCodeFrom, createAiSnapshot, streamAiTransform } from '../api';
import { AI_ACTIONS, type AiActionKind } from './ai-actions';
import type { PMNode } from './prosemirror';

export interface AiRequest {
  kind: AiActionKind;
  source: AiTransformSource;
  /** Screen-space anchor (selection / block) the popover points at. */
  anchor: { top: number; left: number };
  onReplace?: (text: string) => void;
  onInsert: (text: string) => void;
  /** Only set for full-page operations on an unsaved draft. */
  snapshotPayload?: { title: string; contentJson: PMNode; textContent: string };
  /** Editor/page identity guard checked before applying a result. */
  canApply?: () => boolean;
}

const ERROR_MESSAGES: Partial<Record<AiTransformErrorCode, string>> = {
  EMPTY_INPUT: '没有可处理的内容。',
  INPUT_TOO_LARGE: '内容超出处理上限，请选择章节或缩小选区。',
  FORBIDDEN: '当前空间没有 AI 操作权限。',
  RATE_LIMITED: '请求过于频繁，请稍后再试。',
  VERSION_CONFLICT: '正文已更新，请重新载入页面后再试。',
  SNAPSHOT_EXPIRED: '临时内容已过期，正在重新上传…',
  AI_DISABLED: '当前空间已禁用 AI。',
  PROVIDER_UNAVAILABLE: '模型不可用，请检查 AI 配置。',
  TRUNCATED_OUTPUT: '模型输出被截断，未采用结果；请缩小范围重试。',
  TIMEOUT: '处理超时，请缩小范围后重试。',
  CANCELLED: '请求已取消。',
  UPSTREAM_ERROR: '模型请求失败，请重试。',
  INTERNAL: '处理失败，请重试。'
};

/** Streaming AI result popover for the independent text-transform pipeline. */
export function AiPopover({
  request,
  workspaceId,
  spaceId,
  pageId,
  onClose
}: {
  request: AiRequest;
  workspaceId: string;
  spaceId: string;
  pageId?: string;
  onClose: () => void;
}) {
  const def = AI_ACTIONS[request.kind];
  const [text, setText] = useState('');
  const [status, setStatus] = useState<'loading' | 'done' | 'error'>('loading');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<{ message: string; current: number; total: number } | null>(null);
  const [mock, setMock] = useState(false);
  const [stats, setStats] = useState<AiTransformStats | null>(null);
  const [copied, setCopied] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const finalTextRef = useRef('');
  const draftIdRef = useRef(`draft-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  // Reused across regenerate/retry; only reset for a new request or when the
  // server explicitly reports SNAPSHOT_EXPIRED.
  const snapshotIdRef = useRef<string | null>(null);

  const run = async (options: { regenerate?: boolean; snapshotRetried?: boolean; forceSnapshot?: boolean } = {}) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const runId = ++runIdRef.current;
    finalTextRef.current = '';
    setText('');
    setError('');
    setProgress(null);
    setStats(null);
    setStatus('loading');

    const alive = () => runId === runIdRef.current;
    const fail = (code: AiTransformErrorCode, message?: string) => {
      if (!alive()) return;
      ended = true;
      setError(message ?? ERROR_MESSAGES[code] ?? 'AI 请求失败');
      setStatus('error');
    };

    let ended = false;
    let source = request.source;
    if (source.type === 'snapshot') {
      const reusableId = options.forceSnapshot ? null : (source.snapshotId || snapshotIdRef.current);
      if (reusableId) {
        source = { type: 'snapshot', snapshotId: reusableId };
      } else {
        if (!request.snapshotPayload) {
          fail('SNAPSHOT_EXPIRED', '无法准备当前正文快照，请保存笔记后重试。');
          return;
        }
        try {
          const snapshot = await createAiSnapshot({
            workspaceId,
            spaceId,
            pageId,
            draftId: pageId ? undefined : draftIdRef.current,
            title: request.snapshotPayload.title,
            contentJson: request.snapshotPayload.contentJson
          }, ctrl.signal);
          if (!alive()) return;
          snapshotIdRef.current = snapshot.snapshotId;
          source = { type: 'snapshot', snapshotId: snapshot.snapshotId };
        } catch (err) {
          if (!alive() || (err instanceof Error && err.name === 'AbortError')) return;
          const message = typeof (err as Error)?.message === 'string' ? (err as Error).message : '';
          fail('UPSTREAM_ERROR', message || '快照上传失败');
          return;
        }
      }
    }
    if (!alive()) return;

    const onEvent = (ev: AiTransformEvent) => {
      if (!alive()) return;
      switch (ev.type) {
        case 'meta':
          setMock(ev.mock);
          if (ev.segments > 1) setProgress({ message: `共 ${ev.segments} 段`, current: 0, total: ev.segments });
          break;
        case 'progress':
          setProgress({ message: ev.message ?? ev.stage, current: ev.current, total: ev.total });
          break;
        case 'token':
          setText((prev) => prev + ev.text);
          break;
        case 'done':
          ended = true;
          finalTextRef.current = ev.text;
          setText(ev.text);
          setStats(ev.stats);
          setProgress(null);
          setStatus('done');
          break;
        case 'error':
          if (ev.code === 'SNAPSHOT_EXPIRED' && !options.snapshotRetried && request.snapshotPayload) {
            snapshotIdRef.current = null;
            void run({ ...options, snapshotRetried: true, forceSnapshot: true });
            return;
          }
          fail(ev.code, ev.message);
          break;
      }
    };

    try {
      await streamAiTransform({
        workspaceId,
        spaceId,
        pageId,
        draftId: pageId ? undefined : draftIdRef.current,
        action: request.kind,
        source,
        options: options.regenerate ? { regenerate: true } : undefined,
        requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      }, onEvent, ctrl.signal);
      if (alive() && !ended) {
        setError('生成未正常结束，请重试。');
        setStatus('error');
      }
    } catch (err) {
      if (!alive() || (err instanceof Error && err.name === 'AbortError')) return;
      if (err instanceof ApiError) {
        const code = aiErrorCodeFrom(err.status, err.data);
        fail(code, ERROR_MESSAGES[code] ?? err.message);
        return;
      }
      const message = typeof (err as Error)?.message === 'string' ? (err as Error).message : '';
      fail('UPSTREAM_ERROR', message || undefined);
    }
  };

  useEffect(() => {
    snapshotIdRef.current = null;
    void run();
    return () => abortRef.current?.abort();
  }, [request]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const finalText = (finalTextRef.current || text).trim();
  // Streamed tokens must be visible while loading; only a completed result
  // may be replaced / inserted / copied.
  const previewText = status === 'done' ? finalText : text;
  const finalResult = status === 'done' ? finalText : '';
  const canApplyNow = () => (request.canApply ? request.canApply() : true);
  const identityValid = canApplyNow();
  const stale = status === 'done' && !identityValid;
  const ready = status === 'done' && !!finalResult && identityValid;

  const doReplace = () => {
    if (!ready || !request.onReplace) return;
    if (!canApplyNow()) return;
    request.onReplace(finalResult);
    onClose();
  };
  const doInsert = () => {
    if (!ready) return;
    if (!canApplyNow()) return;
    request.onInsert(finalResult);
    onClose();
  };
  const doCopy = async () => {
    if (!ready) return;
    try { await navigator.clipboard.writeText(finalResult); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { /* ignore */ }
  };

  // Keep the whole popover (including its action buttons) inside the viewport,
  // even when the selection is near the bottom and streaming output grows the
  // body. Use untransformed sizes so the popIn scale animation cannot skew it.
  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const place = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const pad = 8;
      const top = Math.min(Math.max(pad, request.anchor.top + 8), Math.max(pad, window.innerHeight - h - pad));
      const left = Math.min(Math.max(pad, request.anchor.left - w / 2), Math.max(pad, window.innerWidth - w - pad));
      setPos((prev) => (prev.top === top && prev.left === left ? prev : { top, left }));
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [request.anchor.top, request.anchor.left]);

  return (
    <div ref={popRef} className="ai-pop" style={{ top: pos.top, left: pos.left }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="ai-pop-head">
        <span className="ai-pop-title"><Sparkles size={14} /> AI {def.label}</span>
        <button className="ai-pop-x" title="关闭" onClick={onClose}><X size={14} /></button>
      </div>

      <div className="ai-pop-body">
        {status === 'error' ? (
          <div className="ai-pop-error">{error}</div>
        ) : (
          <div className="ai-pop-text">
            {previewText || (
              <span className="ai-pop-hint">
                <Loader2 className="spin" size={13} />
                {progress?.message ?? '正在生成…'}
              </span>
            )}
            {status === 'loading' && previewText && <span className="ai-caret" />}
          </div>
        )}
        {mock && <div className="ai-pop-hint ai-pop-mock">模拟模式：结果为本地占位内容，不代表真实模型输出。</div>}
        {progress && progress.total > 1 && status !== 'error' && (
          <div className="ai-pop-progress">正在处理第 {Math.min(progress.current, progress.total)}/{progress.total} 项</div>
        )}
        {stale && <div className="ai-pop-hint ai-pop-stale">正文已变化，旧位置不可应用，请重新生成。</div>}
        {stats && status === 'done' && (
          <div className="ai-pop-stats">
            {stats.cacheHits > 0 ? `命中缓存 ${stats.cacheHits} 次 · ` : ''}
            模型调用 {stats.modelCalls} 次 · {stats.durationMs}ms（token 为估算）
          </div>
        )}
      </div>

      <div className="ai-pop-actions">
        {status === 'error' ? (
          <button className="ai-pop-btn" onClick={() => void run()}><RotateCw size={13} /> 重试</button>
        ) : (
          <>
            {def.canReplace && request.onReplace && (
              <button className="ai-pop-btn primary" disabled={!ready} onClick={doReplace}><Check size={13} /> 替换</button>
            )}
            <button className="ai-pop-btn" disabled={!ready} onClick={doInsert}><CornerDownLeft size={13} /> 插入下方</button>
            <button className="ai-pop-btn" disabled={!ready} onClick={() => void doCopy()}>
              {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? '已复制' : '复制'}
            </button>
            <button className="ai-pop-btn" disabled={status === 'loading'} onClick={() => void run({ regenerate: true })}>
              <RotateCw size={13} /> 重新生成
            </button>
          </>
        )}
      </div>
    </div>
  );
}
