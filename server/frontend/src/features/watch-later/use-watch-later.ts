import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { fetchWatchLater, removeFromWatchLater, saveForLater } from "@/api/client";
import type { SearchResult, WatchLaterResponse } from "@/api/types";

const KEY = ["watch-later"];

/** The signed-in person's list, newest first. */
export function useWatchLaterList() {
  return useQuery({ queryKey: KEY, queryFn: fetchWatchLater, staleTime: 30_000 });
}

/** Whether a title is on the list, and a way to change that. Shows at once and goes back if it couldn't be saved. */
export function useWatchLater(result: SearchResult) {
  const queryClient = useQueryClient();
  const { data } = useWatchLaterList();
  const saved = data?.items.some((item) => item.key === result.key) ?? false;
  const change = useMutation({
    // One after another, so the last press is the one kept.
    mutationKey: KEY,
    scope: { id: "watch-later" },
    mutationFn: (save: boolean) => (save ? saveForLater(result) : removeFromWatchLater(result.key)),
    onMutate: async (save) => {
      await queryClient.cancelQueries({ queryKey: KEY });
      const before = queryClient.getQueryData<WatchLaterResponse>(KEY);
      const others = (before?.items ?? []).filter((item) => item.key !== result.key);
      queryClient.setQueryData<WatchLaterResponse>(KEY, { items: save ? [result, ...others] : others });
      return before;
    },
    onSuccess: (answer) => {
      if (queryClient.isMutating({ mutationKey: KEY }) === 1) queryClient.setQueryData(KEY, answer);
    },
    onError: (error, _save, before) => {
      queryClient.setQueryData(KEY, before);
      toast.error("Could not change Watch Later", { description: error.message });
    },
  });
  return { loaded: data !== undefined, saved, toggle: () => change.mutate(!saved) };
}
