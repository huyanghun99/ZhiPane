import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type TaskWorkbenchState,
  defaultTaskWorkbenchState,
  parseTaskWorkbenchState,
  validateProjectScope,
  workbenchStorageKey
} from './taskWorkbenchState';

export interface TaskWorkbenchApi {
  state: TaskWorkbenchState;
  update: (patch: Partial<TaskWorkbenchState>) => void;
}

/**
 * Workspace-scoped workbench state. Re-reads storage whenever the user or
 * workspace changes so settings never leak across workspaces.
 */
export function useTaskWorkbenchState(
  userId: string,
  workspaceId: string | undefined,
  projects: { id: string }[] | null,
  projectsLoaded: boolean
): TaskWorkbenchApi {
  const storageKey = workspaceId ? workbenchStorageKey(userId, workspaceId) : null;
  const [state, setState] = useState<TaskWorkbenchState>(() => {
    if (!storageKey) return defaultTaskWorkbenchState();
    try { return parseTaskWorkbenchState(sessionStorage.getItem(storageKey)); } catch { return defaultTaskWorkbenchState(); }
  });
  const loadedKeyRef = useRef<string | null>(storageKey);

  // Reload on user/workspace switch — never rely only on useState initialiser.
  useEffect(() => {
    if (loadedKeyRef.current === storageKey) return;
    loadedKeyRef.current = storageKey;
    if (!storageKey) { setState(defaultTaskWorkbenchState()); return; }
    try { setState(parseTaskWorkbenchState(sessionStorage.getItem(storageKey))); }
    catch { setState(defaultTaskWorkbenchState()); }
  }, [storageKey]);

  // Validate the persisted project only after projects have actually loaded.
  useEffect(() => {
    if (!projectsLoaded) return;
    setState((prev) => {
      const next = validateProjectScope(prev, projects);
      return next.projectId === prev.projectId ? prev : next;
    });
  }, [projectsLoaded, projects]);

  // Persist after every change (including the reload above).
  useEffect(() => {
    if (!storageKey) return;
    try { sessionStorage.setItem(storageKey, JSON.stringify(state)); } catch { /* ignore */ }
  }, [storageKey, state]);

  const update = useCallback((patch: Partial<TaskWorkbenchState>) => {
    setState((prev) => ({ ...prev, ...patch }));
  }, []);

  return { state, update };
}
