import { api, post, patch, del } from '../../api';

// ---------------------------------------------------------------- types
export interface NavLink {
  id: string;
  groupId: string;
  name: string;
  url: string;
  iconChar: string | null;
  position: number;
  openCount: number;
  lastOpenedAt: string | null;
}

export interface NavGroup {
  id: string;
  workspaceId: string;
  title: string;
  position: number;
  links: NavLink[];
}

export interface SearchEngine {
  id: string;
  workspaceId: string;
  name: string;
  urlTemplate: string;
  isDefault: boolean;
}

// ---------------------------------------------------------------- api
let activeWorkspaceId = '';
export function setNavWorkspaceId(id: string) { activeWorkspaceId = id; }
function wsParams(base: URLSearchParams = new URLSearchParams()): string {
  if (activeWorkspaceId) base.set('workspaceId', activeWorkspaceId);
  const s = base.toString();
  return s ? `?${s}` : '';
}
function wsBody<T extends object>(body: T): T & { workspaceId?: string } {
  return activeWorkspaceId ? { ...body, workspaceId: activeWorkspaceId } : body;
}

export async function listNav(): Promise<{ groups: NavGroup[] }> {
  return api(`/api/nav${wsParams()}`);
}

export async function createGroup(title: string, position?: number): Promise<{ group: NavGroup }> {
  return post('/api/nav/groups', wsBody({ title, position }));
}

export async function updateGroup(id: string, body: { title?: string; position?: number }): Promise<{ group: NavGroup }> {
  return patch(`/api/nav/groups/${id}`, wsBody(body));
}

export async function deleteGroup(id: string): Promise<{ ok: true }> {
  return del(`/api/nav/groups/${id}${wsParams()}`);
}

export async function createLink(groupId: string, body: { name: string; url: string; iconChar?: string | null; position?: number }): Promise<{ link: NavLink }> {
  return post(`/api/nav/groups/${groupId}/links`, wsBody(body));
}

export async function updateLink(id: string, body: { name?: string; url?: string; iconChar?: string | null; position?: number; groupId?: string }): Promise<{ link: NavLink }> {
  return patch(`/api/nav/links/${id}`, wsBody(body));
}

export async function deleteLink(id: string): Promise<{ ok: true }> {
  return del(`/api/nav/links/${id}${wsParams()}`);
}

export async function recordOpen(id: string): Promise<{ link: NavLink }> {
  return post(`/api/nav/links/${id}/open`, wsBody({}));
}

export async function reorderNav(body: {
  groups?: { id: string; position: number }[];
  links?: { id: string; groupId: string; position: number }[];
}): Promise<{ ok: true }> {
  return post('/api/nav/reorder', wsBody(body));
}

export async function getSearchEngines(): Promise<{ engines: SearchEngine[] }> {
  return api(`/api/nav/search-engine${wsParams()}`);
}

export async function setSearchEngine(body: { id?: string; name: string; urlTemplate: string; isDefault?: boolean }): Promise<{ engine: SearchEngine }> {
  return api('/api/nav/search-engine', { method: 'PUT', body: JSON.stringify(wsBody(body)) });
}
export async function deleteSearchEngine(id: string): Promise<{ ok: boolean }> {
  return del(`/api/nav/search-engine/${id}${wsParams()}`);
}

export async function exportNav(): Promise<{ groups: { id: string; title: string; links: { id: string; name: string; url: string; iconChar: string | null }[] }[] }> {
  return api(`/api/nav/export${wsParams()}`);
}

export async function importNav(groups: { title: string; links: { name: string; url: string; iconChar?: string }[] }[]): Promise<{ imported: number }> {
  return post('/api/nav/import', wsBody({ groups }));
}

/** Build a search URL from a saved engine template. */
export function buildSearchUrl(template: string, query: string): string {
  return template.replace('%s', encodeURIComponent(query));
}

/** Extract the first character as a CSS text-icon (PersonalNav behavior). */
export function firstChar(name: string): string {
  return name ? name.trim().charAt(0).toUpperCase() : '?';
}
