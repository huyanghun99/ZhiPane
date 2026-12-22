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
// Every request carries the workspace explicitly. A module-level "current"
// id made first paints race with the shell's useEffect during fast switches.
function wsParams(workspaceId: string, base: URLSearchParams = new URLSearchParams()): string {
  base.set('workspaceId', workspaceId);
  const s = base.toString();
  return s ? `?${s}` : '';
}
function wsBody<T extends object>(workspaceId: string, body: T): T & { workspaceId: string } {
  return { ...body, workspaceId };
}

export async function listNav(workspaceId: string): Promise<{ groups: NavGroup[] }> {
  return api(`/api/nav${wsParams(workspaceId)}`);
}

export async function createGroup(workspaceId: string, title: string, position?: number): Promise<{ group: NavGroup }> {
  return post('/api/nav/groups', wsBody(workspaceId, { title, position }));
}

export async function updateGroup(workspaceId: string, id: string, body: { title?: string; position?: number }): Promise<{ group: NavGroup }> {
  return patch(`/api/nav/groups/${id}`, wsBody(workspaceId, body));
}

export async function deleteGroup(workspaceId: string, id: string): Promise<{ ok: true }> {
  return del(`/api/nav/groups/${id}${wsParams(workspaceId)}`);
}

export async function createLink(workspaceId: string, groupId: string, body: { name: string; url: string; iconChar?: string | null; position?: number }): Promise<{ link: NavLink }> {
  return post(`/api/nav/groups/${groupId}/links`, wsBody(workspaceId, body));
}

export async function updateLink(workspaceId: string, id: string, body: { name?: string; url?: string; iconChar?: string | null; position?: number; groupId?: string }): Promise<{ link: NavLink }> {
  return patch(`/api/nav/links/${id}`, wsBody(workspaceId, body));
}

export async function deleteLink(workspaceId: string, id: string): Promise<{ ok: true }> {
  return del(`/api/nav/links/${id}${wsParams(workspaceId)}`);
}

export async function recordOpen(workspaceId: string, id: string): Promise<{ link: NavLink }> {
  return post(`/api/nav/links/${id}/open`, wsBody(workspaceId, {}));
}

export async function reorderNav(workspaceId: string, body: {
  groups?: { id: string; position: number }[];
  links?: { id: string; groupId: string; position: number }[];
}): Promise<{ ok: true }> {
  return post('/api/nav/reorder', wsBody(workspaceId, body));
}

export async function getSearchEngines(workspaceId: string): Promise<{ engines: SearchEngine[] }> {
  return api(`/api/nav/search-engine${wsParams(workspaceId)}`);
}

export async function setSearchEngine(workspaceId: string, body: { id?: string; name: string; urlTemplate: string; isDefault?: boolean }): Promise<{ engine: SearchEngine }> {
  return api('/api/nav/search-engine', { method: 'PUT', body: JSON.stringify(wsBody(workspaceId, body)) });
}
export async function deleteSearchEngine(workspaceId: string, id: string): Promise<{ ok: boolean }> {
  return del(`/api/nav/search-engine/${id}${wsParams(workspaceId)}`);
}

export async function exportNav(workspaceId: string): Promise<{ groups: { id: string; title: string; links: { id: string; name: string; url: string; iconChar: string | null }[] }[] }> {
  return api(`/api/nav/export${wsParams(workspaceId)}`);
}

export async function importNav(workspaceId: string, groups: { title: string; links: { name: string; url: string; iconChar?: string | null }[] }[]): Promise<{ imported: number }> {
  return post('/api/nav/import', wsBody(workspaceId, { groups }));
}

/** Build a search URL from a saved engine template. */
export function buildSearchUrl(template: string, query: string): string {
  return template.replace('%s', encodeURIComponent(query));
}

/** Extract the first character as a CSS text-icon (PersonalNav behavior). */
export function firstChar(name: string): string {
  return name ? name.trim().charAt(0).toUpperCase() : '?';
}
