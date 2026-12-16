import { memo, useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { Download, ExternalLink, FileCode, Maximize2, Pencil, Trash2, Upload, X } from 'lucide-react';
import { useToast } from '../components/Toast';
import {
  HTML_BLOCK_MAX_BYTES, clampHtmlBlockHeight, extractHtmlTitle,
  hasExternalResources, htmlByteSize
} from './htmlText';

const SANDBOX = 'allow-scripts allow-forms allow-popups allow-downloads';

function openHtmlWindow(html: string) {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank', 'noopener,noreferrer');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function downloadHtml(html: string, filename: string) {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'html-preview.html';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const stop = (e: ReactMouseEvent) => e.stopPropagation();

export const HtmlBlockView = memo(function HtmlBlockView({
  node, updateAttributes, deleteNode, selected, editor
}: NodeViewProps) {
  const html = String(node.attrs.html ?? '');
  const attrTitle = String(node.attrs.title ?? '');
  const title = attrTitle || extractHtmlTitle(html) || 'HTML 预览';
  const filename = node.attrs.filename ? String(node.attrs.filename) : '';
  const editable = editor.isEditable;
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [editing, setEditing] = useState(!html);
  const [draftHtml, setDraftHtml] = useState(html);
  const [draftTitle, setDraftTitle] = useState(attrTitle);
  const [draftFilename, setDraftFilename] = useState(filename);
  const [height, setHeight] = useState(clampHtmlBlockHeight(node.attrs.height));
  const [resizing, setResizing] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    if (!editing) {
      setDraftHtml(html);
      setDraftTitle(attrTitle);
      setDraftFilename(filename);
    }
    setHeight(clampHtmlBlockHeight(node.attrs.height));
  }, [html, attrTitle, filename, node.attrs.height, editing]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setFullscreen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  const size = htmlByteSize(html);
  const external = hasExternalResources(html);
  const displayName = draftFilename || title || 'html-preview.html';

  const applyDraft = (value: string) => {
    setDraftHtml(value);
    if (!draftTitle.trim()) setDraftTitle(extractHtmlTitle(value));
  };

  const acceptFile = async (file?: File | null) => {
    if (!file) return;
    if (!/\.html?$/i.test(file.name) && !/text\/html/i.test(file.type)) {
      toast.error('请选择 .html 或 .htm 文件');
      return;
    }
    const text = await file.text();
    if (htmlByteSize(text) > HTML_BLOCK_MAX_BYTES) {
      toast.error('HTML 超过 1MB，请精简后再插入');
      return;
    }
    setDraftFilename(file.name);
    applyDraft(text);
  };

  const save = () => {
    if (htmlByteSize(draftHtml) > HTML_BLOCK_MAX_BYTES) {
      toast.error('HTML 超过 1MB，请精简后再保存');
      return;
    }
    updateAttributes({
      html: draftHtml,
      title: draftTitle.trim() || extractHtmlTitle(draftHtml) || 'HTML 预览',
      filename: draftFilename || null
    });
    setEditing(false);
  };

  const cancel = () => {
    if (!html) { deleteNode?.(); return; }
    setDraftHtml(html);
    setDraftTitle(attrTitle);
    setDraftFilename(filename);
    setEditing(false);
  };

  const startResize = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startHeight = height;
    let lastY = startY;
    setResizing(true);
    const onMove = (ev: MouseEvent) => {
      lastY = ev.clientY;
      setHeight(clampHtmlBlockHeight(startHeight + ev.clientY - startY));
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      setResizing(false);
      updateAttributes({ height: clampHtmlBlockHeight(startHeight + lastY - startY) });
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    void acceptFile(e.dataTransfer.files?.[0]);
  };

  const frame = (full: boolean) => (
    <iframe
      title={title}
      srcDoc={html}
      sandbox={SANDBOX}
      referrerPolicy="no-referrer"
      className="html-block-frame"
      style={full ? undefined : { pointerEvents: resizing ? 'none' : 'auto' }}
    />
  );

  const toolbar = (
    <div className="html-block-bar" contentEditable={false}>
      <FileCode size={14} className="html-block-icon" />
      {editing ? (
        <input
          className="html-block-title-input"
          value={draftTitle}
          placeholder="HTML 预览"
          onChange={(e) => setDraftTitle(e.target.value)}
          onMouseDown={stop}
        />
      ) : (
        <span className="html-block-title">{title}</span>
      )}
      <span className="html-block-size">{Math.max(1, Math.round(size / 1024))} KB</span>
      {external && <span className="html-block-external" title="源码中包含外部脚本或样式资源">含外链资源</span>}
      <div className="html-block-actions">
        {editable && !editing && (
          <button type="button" className="ml-block-action" title="编辑源码" onMouseDown={stop} onClick={() => { setDraftHtml(html); setDraftTitle(attrTitle); setEditing(true); }}>
            <Pencil size={13} /> 编辑
          </button>
        )}
        {!editing && (
          <>
            <button type="button" className="ml-block-action" title="全屏查看" onMouseDown={stop} onClick={() => setFullscreen(true)}><Maximize2 size={13} /></button>
            <button type="button" className="ml-block-action" title="新窗口打开" onMouseDown={stop} onClick={() => openHtmlWindow(html)}><ExternalLink size={13} /></button>
            <button type="button" className="ml-block-action" title="下载 HTML" onMouseDown={stop} onClick={() => downloadHtml(html, displayName)}><Download size={13} /></button>
          </>
        )}
        {editable && (
          <button type="button" className="ml-block-del" title="删除块" onMouseDown={stop} onClick={() => deleteNode?.()}><Trash2 size={13} /></button>
        )}
      </div>
    </div>
  );

  return (
    <NodeViewWrapper className={`ml-block html-block${selected ? ' ml-block-selected' : ''}`} data-drag-handle data-kind="html">
      {toolbar}
      {editing && editable ? (
        <div className="html-block-editor" onDrop={onDrop} onDragOver={(e) => e.preventDefault()}>
          <textarea
            className="html-block-source"
            value={draftHtml}
            spellCheck={false}
            placeholder="粘贴单文件 HTML，或把 .html 文件拖到这里…"
            onChange={(e) => applyDraft(e.target.value)}
            onMouseDown={stop}
          />
          <div className="html-block-editor-foot">
            <input
              ref={fileRef}
              type="file"
              accept=".html,.htm,text/html"
              style={{ display: 'none' }}
              onChange={(e) => { void acceptFile(e.target.files?.[0]); e.target.value = ''; }}
            />
            <button type="button" className="ml-block-action" onMouseDown={stop} onClick={() => fileRef.current?.click()}><Upload size={13} /> 上传 .html</button>
            <span className="html-block-hint">单块上限 1MB · 预览在沙箱 iframe 中运行</span>
            <button type="button" className="ml-block-action" onMouseDown={stop} onClick={cancel}>取消</button>
            <button type="button" className="primary sm" onMouseDown={stop} onClick={save}>保存并预览</button>
          </div>
        </div>
      ) : (
        <>
          {html ? (
            <div className="html-block-canvas" style={{ height }}>
              {frame(false)}
              {resizing && <div className="html-block-shield" />}
            </div>
          ) : (
            <div className="html-block-empty">暂无 HTML 内容。点击「编辑」粘贴代码或上传文件。</div>
          )}
          {html && <div className="html-block-resize" title="拖动调整预览高度" onMouseDown={startResize} />}
        </>
      )}

      {fullscreen && createPortal(
        <div className="modal-backdrop drawio-backdrop" onMouseDown={() => setFullscreen(false)}>
          <div className="modal drawio-modal html-block-fullscreen" onMouseDown={stop}>
            <div className="html-block-fs-head">
              <FileCode size={15} /> <span>{title}</span>
              <div className="html-block-actions">
                <button type="button" className="ml-block-action" onMouseDown={stop} onClick={() => downloadHtml(html, displayName)}><Download size={13} /> 下载</button>
                <button type="button" className="ml-block-action" onMouseDown={stop} onClick={() => openHtmlWindow(html)}><ExternalLink size={13} /> 新窗口</button>
                <button type="button" className="modal-close" onMouseDown={stop} onClick={() => setFullscreen(false)} aria-label="关闭"><X size={18} /></button>
              </div>
            </div>
            <div className="html-block-fs-body">{frame(true)}</div>
          </div>
        </div>,
        document.body
      )}
    </NodeViewWrapper>
  );
});
