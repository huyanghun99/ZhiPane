import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookmarkPlus, Brain, Copy, History, Loader2, Send, Square, Trash2 } from 'lucide-react';
import { api, post, streamRag } from '../../api';
import { setPendingScroll } from '../../editor/scrollTo';
import { useToast } from '../../components/Toast';
import { applyRagEvent, finishTurn, startTurn, type ChatCitation, type ChatMessage } from './chat';
import type { PageDetail, RagSession, Space, Workspace } from '../../types';

// Render the answer while turning inline [n] citation markers into clickable
// badges that jump to the referenced source page (strict-citation UX).
function renderInline(text: string, citations: ChatCitation[], onOpen: (c: ChatCitation) => void) {
  const parts = text.split(/(\[\d+\]|`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, i) => {
    const cite = part.match(/^\[(\d+)\]$/);
    if (cite) {
      const c = citations[Number(cite[1]) - 1];
      return (
        <button key={i} className="cite-badge" title={c?.title ?? `引用 ${cite[1]}`} onClick={() => c && onOpen(c)}>
          {cite[1]}
        </button>
      );
    }
    const code = part.match(/^`([^`]+)`$/);
    if (code) return <code key={i}>{code[1]}</code>;
    const strong = part.match(/^\*\*([^*]+)\*\*$/);
    if (strong) return <strong key={i}>{strong[1]}</strong>;
    return <span key={i}>{part}</span>;
  });
}

/** Minimal Markdown renderer — enough for model answers, no new dependency. */
function MarkdownAnswer({ answer, citations, onOpen }: {
  answer: string; citations: ChatCitation[]; onOpen: (c: ChatCitation) => void;
}) {
  const lines = answer.split('\n');
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  const flushList = () => {
    if (list.length === 0) return;
    blocks.push(<ul key={`ul-${blocks.length}`}>{list.map((s, i) => <li key={i}>{renderInline(s, citations, onOpen)}</li>)}</ul>);
    list = [];
  };
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (inCode) {
        blocks.push(<pre key={`pre-${blocks.length}`}><code>{codeLines.join('\n')}</code></pre>);
        codeLines = [];
      }
      inCode = !inCode;
      continue;
    }
    if (inCode) { codeLines.push(line); continue; }
    const m = line.match(/^\s*(-|\*|\d+\.)\s+(.*)$/);
    if (m) { list.push(m[2]); continue; }
    flushList();
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) blocks.push(<h4 key={`h-${blocks.length}`}>{renderInline(h[2], citations, onOpen)}</h4>);
    else if (line.trim()) blocks.push(<p key={`p-${blocks.length}`}>{renderInline(line, citations, onOpen)}</p>);
  }
  flushList();
  if (codeLines.length) blocks.push(<pre key="pre-tail"><code>{codeLines.join('\n')}</code></pre>);
  return <>{blocks}</>;
}

/**
 * RRF is a rank-fusion score, not a probability. Only show the rank the
 * backend actually produced; never invent a percentage or calibrated grade.
 */
function relevanceLabel(rank?: number): string {
  return typeof rank === 'number' && rank > 0 ? `第 ${rank} 位` : '已引用来源';
}

function SourceList({ citations, spaceName, onOpenPage }: {
  citations: ChatCitation[];
  spaceName: string;
  onOpenPage: (c: ChatCitation) => void;
}) {
  if (citations.length === 0) return null;
  return (
    <div className="chat-sources">
      {citations.map((c, i) => (
        <button key={c.chunkId ?? i} className="src-card" title={c.excerpt}
          onClick={() => onOpenPage(c)}>
          <span className="src-idx">[{i + 1}]</span>
          <span className="src-main">
            <span className="src-title">{c.title || '来源'}</span>
            <span className="src-meta">
              <span className="src-space">{spaceName}</span>
              <span className={`src-rel rel-${typeof c.rank === 'number' && c.rank <= 3 ? 'hi' : 'na'}`}>
                {relevanceLabel(c.rank)}
              </span>
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}

let turnSeq = 0;

export function AskView({ workspace, space, onOpenPage }: {
  workspace: Workspace;
  space: Space;
  onOpenPage: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [activeAssistantId, setActiveAssistantId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const location = useLocation();

  const sessionsQ = useQuery<{ sessions: RagSession[] }>({
    queryKey: ['rag-sessions', space.id],
    queryFn: () => api(`/api/rag/sessions?spaceId=${space.id}`),
    enabled: historyOpen
  });

  const openCitation = (c: ChatCitation) => {
    if (!c.pageId) return;
    if (c.excerpt) setPendingScroll(c.excerpt);
    onOpenPage(c.pageId);
  };

  const restoreSession = useCallback((session: RagSession) => {
    const sid = session.id;
    setMessages([
      { id: `restore:${sid}:user`, role: 'user', content: session.query, citations: [], status: 'done' },
      {
        id: `restore:${sid}:assistant`,
        role: 'assistant',
        content: session.answer,
        citations: (session.citations ?? []).map((c) => ({ title: c.title, pageId: c.pageId })),
        status: 'done'
      }
    ]);
    setHistoryOpen(false);
  }, []);

  // Restore a historical session when the workbench links here with ?sessionId=.
  useEffect(() => {
    const sid = new URLSearchParams(location.search).get('sessionId');
    if (!sid) return;
    let cancelled = false;
    api<{ session: RagSession }>(`/api/rag/sessions/${sid}`)
      .then(({ session }) => { if (!cancelled && session) restoreSession(session); })
      .catch(() => { /* a missing session simply leaves the new-chat state */ });
    return () => { cancelled = true; };
  }, [location.search, restoreSession]);

  // Keep the newest turn visible as tokens stream in.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const stop = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (activeAssistantId) {
      setMessages((prev) => finishTurn(prev, activeAssistantId, 'aborted'));
      setActiveAssistantId(null);
    }
    setStreaming(false);
  };

  const copyAnswer = async (m: ChatMessage) => {
    try {
      await navigator.clipboard.writeText(m.content);
      toast.success('已复制回答');
    } catch {
      toast.error('复制失败，请手动选择文本');
    }
  };

  const saveAnswer = async (m: ChatMessage) => {
    const sources = m.citations
      .map((c, i) => `[${i + 1}] ${c.title || '来源'}${c.pageId ? ` · /p/${c.pageId}` : ''}`)
      .join('\n');
    const title = `问答：${m.content.split('\n')[0].slice(0, 40) || '知识问答'}`;
    try {
      const { page } = await post<{ page: PageDetail }>('/api/capture', {
        workspaceId: workspace.id,
        spaceId: space.id,
        title,
        content: `${m.content}${sources ? `\n\n来源：\n${sources}` : ''}`,
        tags: []
      });
      void qc.invalidateQueries({ queryKey: ['page-tree', space.id] });
      toast.success('已存为笔记', {
        action: { label: '查看 →', onClick: () => onOpenPage(page.id) },
        duration: 6000
      });
    } catch (e) {
      toast.error(`保存笔记失败：${(e as Error).message}`);
    }
  };

  const ask = () => {
    const question = query.trim();
    if (!question || streaming) return;

    const history = messages
      .filter((m) => m.status === 'done')
      .slice(-6)
      .map((m) => ({ role: m.role, content: m.content }));
    const turnId = `t${++turnSeq}`;
    const assistantId = `${turnId}:assistant`;
    setMessages((prev) => startTurn(prev, turnId, question));
    setActiveAssistantId(assistantId);
    setQuery('');
    setStreaming(true);

    const ac = new AbortController();
    abortRef.current = ac;
    streamRag(
      { workspaceId: workspace.id, spaceId: space.id, query: question, extendedThinking: false, history },
      (ev) => setMessages((prev) => applyRagEvent(prev, assistantId, ev)),
      ac.signal
    )
      .catch((e: Error) => {
        if (e.name === 'AbortError') return;
        setMessages((prev) => finishTurn(prev, assistantId, 'error', e.message));
      })
      .finally(() => {
        if (abortRef.current === ac) {
          abortRef.current = null;
          setActiveAssistantId(null);
          setStreaming(false);
          setMessages((prev) => finishTurn(prev, assistantId, 'done'));
        }
      });
  };

  const clear = () => {
    if (streaming) stop();
    setMessages([]);
    inputRef.current?.focus();
  };

  return (
    <div className="chat-view">
      <div className="ask-head">
        <h3><Brain size={18} /> 带引用的问答 <span className="tag">strict citation</span></h3>
        <div className="ask-head-actions">
          <button
            className={`chat-clear${historyOpen ? ' is-active' : ''}`}
            title="历史记录"
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <History size={14} /> 历史记录
          </button>
          {messages.length > 0 && (
            <button className="chat-clear" title="清空对话" onClick={clear}><Trash2 size={14} /> 清空</button>
          )}
        </div>
      </div>

      {historyOpen && (
        <div className="chat-history-drawer">
          <div className="chat-history-head">历史会话 <span className="muted small">当前空间</span></div>
          {sessionsQ.isLoading && <div className="muted small">加载中…</div>}
          {sessionsQ.data?.sessions.length === 0 && <div className="muted small">暂无历史会话。</div>}
          {sessionsQ.data?.sessions.map((s) => (
            <button key={s.id} className="chat-history-item" onClick={() => restoreSession(s)}>
              <span className="chat-history-q">{s.query}</span>
              <span className="muted small">{s.createdAt ? new Date(s.createdAt).toLocaleString() : ''}</span>
            </button>
          ))}
        </div>
      )}

      <div className="chat-scroll" ref={scrollRef}>
        {messages.length === 0 && (
          <div className="chat-empty">
            <span className="chat-empty-icon"><Brain size={30} /></span>
            <h4>向知识库提问</h4>
            <p>回答会先列出引用来源，再逐步生成内容，便于回到原文核对。连续提问会保留在这段对话里。</p>
            <div className="chat-suggestions">
              {['这个空间里有哪些主题？', '总结最近整理的结论', '列出与项目相关的笔记'].map((s) => (
                <button key={s} onClick={() => { setQuery(s); inputRef.current?.focus(); }}>{s}</button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`chat-row ${m.role}`}>
            {m.role === 'assistant' && <span className="chat-avatar"><Brain size={15} /></span>}
            <div className={`chat-bubble ${m.role}`}>
              {m.role === 'assistant' && m.status === 'retrieving' && (
                <div className="chat-retrieving"><Loader2 className="spin" size={14} /> 正在检索知识库…</div>
              )}
              {m.status === 'error' && <p className="error chat-error">{m.error || '本轮回答失败'}</p>}
              {m.role === 'assistant' && m.status === 'aborted' && !m.content && (
                <span className="muted small">已中止本轮回答</span>
              )}
              {m.content && (
                <div className="answer-text"><MarkdownAnswer answer={m.content} citations={m.citations} onOpen={openCitation} /></div>
              )}
              {m.role === 'assistant' && m.status === 'streaming' && <span className="stream-cursor" />}
              {m.role === 'assistant' && m.status === 'done' && m.citations.length === 0 && m.content && (
                <p className="muted small chat-no-result">知识库中未找到直接引用，可换一种问法或切换空间。</p>
              )}
              {m.role === 'assistant' && (
                <SourceList citations={m.citations} spaceName={space.name} onOpenPage={openCitation} />
              )}
              {m.role === 'assistant' && m.status === 'done' && m.content && (
                <div className="chat-msg-actions">
                  <button onClick={() => void copyAnswer(m)}><Copy size={12} /> 复制</button>
                  <button onClick={() => void saveAnswer(m)}><BookmarkPlus size={12} /> 存为笔记</button>
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="chat-composer">
        <textarea
          ref={inputRef}
          value={query}
          rows={1}
          placeholder="向你的知识库提问…"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); }
          }}
        />
        {streaming ? (
          <button className="chat-stop" onClick={stop} title="中止本轮"><Square size={14} /> 中止</button>
        ) : (
          <button className="primary" disabled={!query.trim()} onClick={ask}><Send size={15} /> 发送</button>
        )}
      </div>
      <p className="chat-hint">Enter 发送 · Shift+Enter 换行 · 每段回答均附引用来源</p>
    </div>
  );
}
