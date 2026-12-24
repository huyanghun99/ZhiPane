import { ExternalLink, Layers, FileText, Tag, X } from 'lucide-react';
import { type GEdge, type GNode, RELATION_LABEL, STATUS_LABEL } from './types';

interface NodeDetailProps {
  node: GNode;
  nodes: GNode[];
  edges: GEdge[];
  onSelectEdge: (id: string) => void;
  onOpenPage: (id: string, chunkId?: string) => void;
  onOpenTopic?: (id: string) => void;
  onClose: () => void;
}

const TYPE_LABEL: Record<GNode['type'], string> = {
  page: '笔记',
  topic: '主题',
  entity: '实体'
};

export function NodeDetail({
  node, nodes, edges, onSelectEdge, onOpenPage, onOpenTopic, onClose
}: NodeDetailProps) {
  const labelOf = new Map(nodes.map((n) => [n.id, n.label]));
  const related = edges.filter((e) => e.source === node.id || e.target === node.id);
  const canOpen = node.type === 'page' || (node.type === 'topic' && !!onOpenTopic);

  return (
    <aside className="evidence-card graph-detail node-detail">
      <header className="evidence-head">
        <b>节点详情</b>
        <button className="icon-btn" title="关闭详情" onClick={onClose}><X size={15} /></button>
      </header>
      <div className="evidence-body">
        <div className="node-detail-title" title={node.label}>
          {node.type === 'topic' ? <Layers size={16} /> : node.type === 'entity' ? <Tag size={16} /> : <FileText size={16} />}
          <span>{node.label}</span>
        </div>
        <div className="ev-field">
          <label>类型</label>
          <span className="tag">{TYPE_LABEL[node.type] ?? node.type}</span>
        </div>
        <div className="ev-field">
          <label>关联关系（{related.length}）</label>
          {related.length === 0 ? (
            <p className="muted small">暂无直接关联</p>
          ) : (
            <div className="node-rel-list">
              {related.map((e) => {
                const otherId = e.source === node.id ? e.target : e.source;
                const other = labelOf.get(otherId);
                return (
                  <button
                    key={e.id}
                    className="node-rel-row"
                    onClick={() => onSelectEdge(e.id)}
                    title={`查看「${RELATION_LABEL[e.relationType] ?? e.relationType}」关系证据`}
                  >
                    <span className="node-rel-label">{RELATION_LABEL[e.relationType] ?? e.relationType}</span>
                    <span className="node-rel-name">{other ?? otherId}</span>
                    <span className={`tag status-${e.status}`}>{STATUS_LABEL[e.status] ?? e.status}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
      <footer className="evidence-actions">
        {canOpen ? (
          <button
            className="primary sm"
            onClick={() => node.type === 'page' ? onOpenPage(node.id) : onOpenTopic?.(node.id)}
          >
            <ExternalLink size={14} />
            {node.type === 'page' ? '打开笔记' : '打开 Wiki 主题'}
          </button>
        ) : (
          <span className="muted small">实体节点暂无独立详情页</span>
        )}
        <div className="spacer" />
        <button className="ghost sm" onClick={onClose}>关闭</button>
      </footer>
    </aside>
  );
}
