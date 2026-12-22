import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { RotateCcw, X } from 'lucide-react';
import { listPageRevisions, restorePageRevision } from '../../api';
import { useDialog } from '../../components/Dialog';
import { useToast } from '../../components/Toast';
import type { PageDetail } from '../../types';

/** Read-only version browser with a guarded one-click restore. */
export function RevisionModal({ pageId, expectedContentVersion, onClose, onRestored }: {
  pageId: string;
  expectedContentVersion: number;
  onClose: () => void;
  onRestored: (page: PageDetail) => void;
}) {
  const dialog = useDialog();
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const revisionsQ = useQuery({
    queryKey: ['page-revisions', pageId],
    queryFn: () => listPageRevisions(pageId)
  });
  const revisions = revisionsQ.data?.revisions ?? [];
  const selected = revisions.find((r) => r.id === selectedId) ?? revisions[0] ?? null;

  const restoreMut = useMutation({
    mutationFn: (revisionId: string) => restorePageRevision(pageId, revisionId, expectedContentVersion),
    onSuccess: (res) => {
      onRestored(res.page as PageDetail);
      onClose();
    },
    onError: (e: Error) => toast.error(`恢复失败：${e.message}`)
  });

  const requestRestore = async () => {
    if (!selected) return;
    const ok = await dialog.confirm({
      title: `恢复到 v${selected.contentVersion}？`,
      message: '当前内容会先存为一个新版本，然后恢复到所选版本。此操作可通过版本历史再次撤销。',
      confirmText: '恢复到此版本',
      danger: true
    });
    if (ok) restoreMut.mutate(selected.id);
  };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', display: 'grid', placeItems: 'center', zIndex: 120 }}>
      <div style={{
        width: 760, maxWidth: '94vw', height: 480, maxHeight: '86vh',
        background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)',
        boxShadow: 'var(--shadow-pop)', display: 'flex', flexDirection: 'column', overflow: 'hidden'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
          <b>版本历史</b>
          <button className="icon-btn" title="关闭" onClick={onClose}><X size={16} /></button>
        </div>
        <div style={{ flex: 1, minHeight: 0, display: 'grid', gridTemplateColumns: '260px minmax(0, 1fr)' }}>
          <div style={{ overflowY: 'auto', borderRight: '1px solid var(--border)', padding: 8 }}>
            {revisionsQ.isLoading && <div className="muted small" style={{ padding: 8 }}>加载中…</div>}
            {!revisionsQ.isLoading && revisions.length === 0 && (
              <div className="muted small" style={{ padding: 8 }}>暂无历史版本。</div>
            )}
            {revisions.map((r) => (
              <button
                key={r.id}
                onClick={() => setSelectedId(r.id)}
                style={{
                  display: 'block', width: '100%', textAlign: 'left', border: 0,
                  borderRadius: 'var(--radius-sm)', padding: '8px 10px', cursor: 'pointer',
                  background: selected?.id === r.id ? 'var(--primary-soft)' : 'transparent',
                  color: 'var(--text)'
                }}
              >
                <b style={{ fontSize: 13 }}>v{r.contentVersion}</b>
                <span className="muted small" style={{ display: 'block' }}>
                  {new Date(r.createdAt).toLocaleString()} · {r.title || '未命名笔记'}
                </span>
              </button>
            ))}
          </div>
          <div style={{ padding: '12px 16px', overflow: 'auto', minWidth: 0 }}>
            {selected ? (
              <>
                <div style={{ marginBottom: 10, fontWeight: 700 }}>{selected.title || '未命名笔记'}</div>
                <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.7, fontSize: 13, color: 'var(--text-2)', margin: 0 }}>
                  {selected.textContent}
                </pre>
              </>
            ) : (
              <div className="muted small">从左侧选择一个版本查看内容。</div>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '10px 16px', borderTop: '1px solid var(--border)' }}>
          <button className="ghost sm" onClick={onClose}>关闭</button>
          <button className="primary sm" disabled={!selected || restoreMut.isPending} onClick={() => void requestRestore()}>
            <RotateCcw size={13} /> 恢复到此版本
          </button>
        </div>
      </div>
    </div>
  );
}
