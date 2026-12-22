import { memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type NodeViewProps } from '@tiptap/react';
import { Pencil } from 'lucide-react';
import { BlockFrame } from './BlockFrame';
import { BlockPreview } from './BlockPreview';

const EMPTY_XML =
  '<mxGraphModel dx="800" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="800" pageHeight="600" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>';

const DRAWIO_URL =
  'https://embed.diagrams.net/?embed=1&ui=min&proto=json&noSaveBtn=1&noExitBtn=1&saveAndExit=0&spin=0&libraries=1';
/** Fixed origin for both outbound messages and inbound validation. */
const DRAWIO_ORIGIN = 'https://embed.diagrams.net';

export const DrawioView = memo(function DrawioView({ node, updateAttributes, selected, deleteNode }: NodeViewProps) {
  const xml = (node.attrs.xml as string) || '';
  const preview = (node.attrs.preview as string) || '';
  const width = (node.attrs.width as number | null) ?? null;
  const [open, setOpen] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const xmlRef = useRef(xml);
  xmlRef.current = xml;
  const sentLoadRef = useRef(false);
  const pendingCloseRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const dirtyRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const finishCloseRef = useRef<() => void>(() => {});
  const requestXmlRef = useRef<() => void>(() => {});
  const requestPreviewRef = useRef<(nextXml: string) => void>(() => {});
  const saveAndCloseRef = useRef<() => void>(() => {});

  function clearCloseTimer() {
    if (closeTimerRef.current === null) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  }

  function finishClose() {
    clearCloseTimer();
    pendingCloseRef.current = false;
    dirtyRef.current = false;
    setSaving(false);
    setOpen(false);
  }

  function armCloseTimer(ms: number, onTimeout?: () => void) {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (onTimeout) onTimeout();
      else if (pendingCloseRef.current) finishClose();
    }, ms);
  }

  function requestXml() {
    iframeRef.current?.contentWindow?.postMessage(
      JSON.stringify({ action: 'export', format: 'xml' }),
      DRAWIO_ORIGIN
    );
  }

  function requestPreview(nextXml: string) {
    updateAttributes({ xml: nextXml });
    setSaving(true);
    iframeRef.current?.contentWindow?.postMessage(
      JSON.stringify({ action: 'export', format: 'xmlsvg', xml: nextXml }),
      DRAWIO_ORIGIN
    );
  }

  const handleSaveAndClose = () => {
    clearCloseTimer();
    pendingCloseRef.current = true;
    setSaving(true);
    requestXmlRef.current();
    armCloseTimer(1500, () => {
      requestPreviewRef.current(xmlRef.current || EMPTY_XML);
      armCloseTimer(2500);
    });
  };

  finishCloseRef.current = finishClose;
  requestXmlRef.current = requestXml;
  requestPreviewRef.current = requestPreview;
  saveAndCloseRef.current = handleSaveAndClose;

  useEffect(() => () => clearCloseTimer(), []);

  const sendLoad = () => {
    if (sentLoadRef.current) return;
    sentLoadRef.current = true;
    iframeRef.current?.contentWindow?.postMessage(
      JSON.stringify({ action: 'load', xml: xmlRef.current || EMPTY_XML, autosave: 1 }),
      DRAWIO_ORIGIN
    );
  };

  useEffect(() => {
    if (!open) return;
    sentLoadRef.current = false;
    dirtyRef.current = false;
    const handler = (e: MessageEvent) => {
      // Never accept messages from another frame (or an opener) posing as
      // diagrams.net, even if the JSON payload looks valid.
      if (e.origin !== DRAWIO_ORIGIN || e.source !== iframeRef.current?.contentWindow) return;
      let msg: { event?: string; format?: string; xml?: string; data?: unknown; dirty?: boolean } | null = null;
      try {
        msg = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      switch (msg.event) {
        case 'init':
        case 'load':
          sendLoad();
          break;
        case 'autosave':
          if (typeof msg.xml === 'string') xmlRef.current = msg.xml;
          break;
        case 'dirty':
          dirtyRef.current = !!msg.dirty;
          break;
        case 'save':
          if (typeof msg.xml === 'string') xmlRef.current = msg.xml;
          saveAndCloseRef.current();
          break;
        case 'export': {
          const looksLikeXml = typeof msg.data === 'string' && msg.data.trimStart().startsWith('<mx');
          if (msg.format === 'xml' || (!msg.format && looksLikeXml)) {
            const newXml = msg.xml ?? (typeof msg.data === 'string' ? msg.data : '') ?? '';
            if (newXml) xmlRef.current = newXml;
            clearCloseTimer();
            requestPreviewRef.current(newXml || xmlRef.current || EMPTY_XML);
            armCloseTimer(2500);
          } else {
            if (typeof msg.data === 'string') updateAttributes({ preview: msg.data });
            if (pendingCloseRef.current) finishCloseRef.current();
          }
          break;
        }
        case 'exit':
          saveAndCloseRef.current();
          break;
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [open]);

  const actions = (
    <button type="button" className="ml-block-action" onMouseDown={(e) => { e.preventDefault(); setOpen(true); }}>
      <Pencil size={13} /> 编辑图表
    </button>
  );

  return (
    <BlockFrame label="流程图（Draw.io）" kind="drawio" id={node.attrs.id} selected={selected} onDelete={() => deleteNode?.()} actions={actions}>
      <div className="drawio-preview">
        <BlockPreview
          preview={preview}
          alt="diagram"
          emptyText={xml
            ? '流程图已包含 draw.io XML，点击「编辑图表」渲染并生成预览图'
            : '点击「编辑图表」打开 Draw.io 编辑器绘制流程图'}
          width={width}
          updateAttributes={updateAttributes}
          onEdit={() => setOpen(true)}
        />
      </div>

      {open && createPortal(
        <div
          className="modal-backdrop drawio-backdrop"
          draggable={false}
          onDragStart={(e) => e.preventDefault()}
          onMouseDown={(e) => { if (e.target === e.currentTarget) handleSaveAndClose(); }}
        >
          <div
            className="modal drawio-modal"
            draggable={false}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <span>Draw.io 编辑器</span>
              <div className="drawio-head-actions">
                <button
                  type="button"
                  className="primary sm"
                  onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleSaveAndClose(); }}
                >
                  保存并关闭
                </button>
                <button
                  type="button"
                  className="modal-close"
                  aria-label="保存并关闭"
                  onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleSaveAndClose(); }}
                >
                  ×
                </button>
              </div>
            </div>
            <iframe
              ref={iframeRef}
              className="drawio-frame"
              src={DRAWIO_URL}
              title="Draw.io"
              onLoad={() => setTimeout(sendLoad, 1200)}
            />
            {saving && (
              <div className="drawio-loading">正在保存…</div>
            )}
          </div>
        </div>,
        document.body
      )}
    </BlockFrame>
  );
});
