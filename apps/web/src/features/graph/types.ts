/** Unified graph protocol shared by the canvas, details and toolbar. */
export type GNodeType = 'page' | 'topic' | 'entity';
export type GNode = { id: string; type: GNodeType; label: string };
export type GEdge = {
  id: string;
  source: string;
  target: string;
  relationType: string;
  confidence: number;
  status: string;
  evidence: Record<string, unknown>;
};
export type GraphData = {
  nodes: GNode[];
  edges: GEdge[];
  /** Present when the server capped the result set. */
  truncated?: boolean;
  nodeBudget?: number;
  edgeBudget?: number;
  centerId?: string | null;
};
export type SpaceLike = { id: string; name: string; workspaceId: string; role?: string };

/** Single selection model: only an ID is stored; the object is derived from fresh data. */
export type Selection =
  | { kind: 'node'; id: string }
  | { kind: 'edge'; id: string }
  | null;

export const RELATION_LABEL: Record<string, string> = {
  related: '相关',
  covers: '涵盖',
  references: '引用',
  derives: '派生',
  linked: '链接'
};

export const STATUS_LABEL: Record<string, string> = {
  suggested: '待确认',
  confirmed: '已确认',
  deleted: '已删除',
  user_edited: '已编辑'
};

/** Directed relations get an arrow; `related` stays undirected. */
export const DIRECTED_RELATIONS = new Set(['covers', 'references', 'derives']);

export const EMPTY_GRAPH: GraphData = { nodes: [], edges: [] };

export function canEditSpaceRole(role?: string): boolean {
  return role === 'admin' || role === 'writer' || role === 'owner';
}
