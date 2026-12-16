import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getFavorites, favoritePage, unfavoritePage } from '../api';

/**
 * Favorites are now persisted per user on the server. The public return
 * signature is unchanged ({ favorites, isFavorite, toggle, remove }) so all
 * callers keep working; optimistic updates make toggles feel local.
 */
export function useFavorites() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['favorites'], queryFn: getFavorites });
  const ids = new Set<string>(data?.favorites ?? []);

  const mutation = useMutation({
    mutationFn: ({ id, next }: { id: string; next: boolean }) =>
      next ? favoritePage(id) : unfavoritePage(id),
    onMutate: async ({ id, next }) => {
      await qc.cancelQueries({ queryKey: ['favorites'] });
      const previous = qc.getQueryData<{ favorites: string[] }>(['favorites']);
      qc.setQueryData<{ favorites: string[] }>(['favorites'], (old) => {
        const nextIds = new Set(old?.favorites ?? []);
        if (next) nextIds.add(id);
        else nextIds.delete(id);
        return { favorites: [...nextIds] };
      });
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(['favorites'], ctx.previous);
    },
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['favorites'] }); }
  });

  const isFavorite = useCallback((id: string) => ids.has(id), [ids]);

  const toggle = useCallback((id: string) => {
    const next = !ids.has(id);
    mutation.mutate({ id, next });
    return next;
  }, [ids, mutation]);

  const remove = useCallback((id: string) => {
    mutation.mutate({ id, next: false });
  }, [mutation]);

  return { favorites: ids, isFavorite, toggle, remove };
}
