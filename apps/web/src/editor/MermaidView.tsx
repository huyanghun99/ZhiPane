import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { type NodeViewProps } from '@tiptap/react';
import { Maximize2, Minus, Pencil, Plus } from 'lucide-react';
import { BlockFrame } from './BlockFrame';
import { startBlockResize } from './blockResize';

// Phase J (S8): Mermaid is ~700KB minified. Load it lazily on first render of
// a mermaid block instead of at module init, so pages without diagrams never
// pay the cost. The import + initialize is guarded so it runs at most once.
type MermaidLib = typeof import('mermaid')['default'];
let mermaidPromise: Promise<MermaidLib> | null = null;
function loadMermaid(): Promise<MermaidLib> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => {
      const lib = m.default;
      lib.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict', fontFamily: 'inherit' });
      return lib;
    });
  }
  return mermaidPromise;
}

let idSeq = 0;

/** Mermaid frontmatter is metadata, not diagram syntax. Keep it for editing
 *  and display the title, but render only the diagram body. */
function splitFrontmatter(src: string): { code: string; title?: string } {
  const match = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(src);
  if (!match) return { code: src };
  const title = /^title:\s*(.+)$/m.exec(match[1])?.[1]?.trim();
  return { code: src.slice(match[0].length), title };
}

export const MermaidView = memo(function MermaidView({ node, updateAttributes, selected, deleteNode }: NodeViewProps) {
  const code = (node.attrs.code as string) || '';
  const width = (node.attrs.width as number | null) ?? null;
  const zoom = Math.min(3, Math.max(0.5, Number(node.attrs.zoom ?? 1)));
  const shellRef = useRef<HTMLDivElement | null>(null);
  const { code: renderCode, title } = useMemo(() => splitFrontmatter(code), [code]);
  const [svg, setSvg] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(code);
  const renderId = useRef(`mmd-${Date.now()}-${idSeq++}`);

  useEffect(() => {
    let cancelled = false;
    const src = renderCode;
    if (!src.trim()) {
      setSvg('');
      setError('');
      return;
    }
    // Lazy-load mermaid, then render. While loading, the placeholder
    // ("渲染中…") stays visible — same UX as before, just deferred I/O.
    loadMermaid()
      .then((mermaid) => mermaid.render(renderId.current, src))
      .then(
        (res) => {
          if (!cancelled) {
            setSvg(res.svg);
            setError('');
          }
        },
        (err) => {
          if (!cancelled) {
            const msg = typeof err === 'string' ? err : String(err?.message ?? err);
            setError(msg);
            setSvg('');
          }
        }
      );
    return () => {
      cancelled = true;
    };
  }, [renderCode]);

  const commit = () => { updateAttributes({ code: draft }); setEditing(false); };
  const setZoom = (next: number) => updateAttributes({ zoom: Math.min(3, Math.max(0.5, Number(next.toFixed(2)))) });
  const actions = (
    <button type="button" className="ml-block-action" onClick={() => {
      if (editing) commit();
      else { setDraft(code); setEditing(true); }
    }}>
      <Pencil size={13} /> {editing ? '完成' : '编辑'}
    </button>
  );

  return (
    <BlockFrame label="流程图" kind="mermaid" id={node.attrs.id} selected={selected} onDelete={() => deleteNode?.()} actions={actions}>
      {editing ? (
        <textarea
          className="mermaid-editor"
          value={draft}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
        />
      ) : (
        <div className="mermaid-size-shell" ref={shellRef} style={{ width: width ? `${width}px` : '100%' }}>
          <div className="mermaid-zoom" contentEditable={false}>
            <button title="缩小" onMouseDown={(e) => e.preventDefault()} onClick={() => setZoom(zoom - 0.25)}><Minus size={12} /></button>
            <span>{Math.round(zoom * 100)}%</span>
            <button title="放大" onMouseDown={(e) => e.preventDefault()} onClick={() => setZoom(zoom + 0.25)}><Plus size={12} /></button>
            <button title="适应宽度并重置缩放" onMouseDown={(e) => e.preventDefault()} onClick={() => { updateAttributes({ width: null, zoom: 1 }); }}><Maximize2 size={12} /></button>
          </div>
          <div
            className="mermaid-render"
            contentEditable={false}
            onDoubleClick={() => { setDraft(code); setEditing(true); }}
          >
            {title && <div className="mermaid-title">{title}</div>}
            {error ? (
              <pre className="mermaid-error">{error}</pre>
            ) : svg ? (
              <div className="mermaid-svg-wrap" style={{ width: `${Math.round(zoom * 100)}%` }} dangerouslySetInnerHTML={{ __html: svg }} />
            ) : (
              <div className="mermaid-placeholder">渲染中…</div>
            )}
          </div>
          <div
            className="ml-resize-handle br"
            title="拖动调整图表宽度"
            onMouseDown={(e) => startBlockResize(e, width, shellRef, updateAttributes)}
          />
        </div>
      )}
    </BlockFrame>
  );
});
