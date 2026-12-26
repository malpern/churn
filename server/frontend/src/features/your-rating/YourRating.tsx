import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { toast } from "sonner";

import { clearYourRating, fetchLibrary, fetchYourRatings, rateTitle, rememberAsked } from "@/api/client";
import type { YourRatingsResponse } from "@/api/types";
import { cn } from "@/lib/utils";

import { CHOICES, ratedTitle, ratingOf, type Verdict } from "./your-rating";

const KEY = ["your-ratings"];

/**
 * Three thumbs for what the signed-in person thought of a title in the
 * library. Pressing the chosen one again takes the rating back. Shows nothing
 * until the rating is known, so a thumb never lights up late.
 */
export function YourRating({ itemId, className }: { itemId: string; className?: string }) {
  const { title, rating, loaded, choose } = useYourRating(itemId);
  if (!title || !loaded) return null;
  return (
    <div role="group" aria-label="Your rating" className={cn("flex items-center gap-1", className)}>
      {CHOICES.map(({ verdict, label }) => {
        const chosen = rating?.verdict === verdict;
        return (
          <button
            key={verdict}
            type="button"
            aria-label={label}
            title={label}
            aria-pressed={chosen}
            onClick={() => choose(chosen ? undefined : verdict)}
            className={cn(
              "flex h-11 min-w-11 items-center justify-center rounded-full px-3 outline-none transition-[color,background-color,transform] duration-100 focus-visible:ring-2 focus-visible:ring-ring active:scale-95 motion-reduce:transition-none",
              chosen ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <VerdictIcon verdict={verdict} filled={chosen} />
          </button>
        );
      })}
    </div>
  );
}

/** Asked once, when a movie or a season ends. Nothing for a title already rated or asked about. */
export function AskForRating({ itemId, name }: { itemId: string; name: string }) {
  const { title, rating, loaded, markAsked } = useYourRating(itemId);
  // Decided when the question first could show, so answering doesn't remove it.
  const asking = useRef<boolean | null>(null);
  if (asking.current === null && title && loaded) asking.current = rating === undefined;
  const ask = asking.current === true;
  useEffect(() => {
    if (ask) markAsked();
    // Only when the question appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask]);
  if (!ask) return null;
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <p className="text-lg font-medium">What did you think of {name}?</p>
      <YourRating itemId={itemId} />
    </div>
  );
}

function useYourRating(itemId: string) {
  const queryClient = useQueryClient();
  const library = useQuery({ queryKey: ["library"], queryFn: fetchLibrary, staleTime: 60_000 });
  const ratings = useQuery({ queryKey: KEY, queryFn: fetchYourRatings, staleTime: 60_000 });
  const title = ratedTitle(library.data?.items, itemId);
  const keep = (data: YourRatingsResponse) => queryClient.setQueryData(KEY, data);

  const choice = useMutation({
    // One after another, so the last thumb pressed is the one kept.
    mutationKey: KEY,
    scope: { id: "your-rating" },
    mutationFn: (verdict: Verdict | undefined) =>
      verdict ? rateTitle(title!, verdict) : clearYourRating(title!),
    onMutate: async (verdict) => {
      await queryClient.cancelQueries({ queryKey: KEY });
      const before = queryClient.getQueryData<YourRatingsResponse>(KEY);
      const { kind, tmdbId } = title!;
      keep({
        ratings: [
          { kind, tmdbId, ...(verdict ? { verdict } : {}) },
          ...(before?.ratings ?? []).filter((entry) => entry.kind !== kind || entry.tmdbId !== tmdbId),
        ],
      });
      return before;
    },
    onSuccess: (data) => {
      if (queryClient.isMutating({ mutationKey: KEY }) === 1) keep(data);
      void queryClient.invalidateQueries({ queryKey: ["recommendations"] });
    },
    onError: (error, _verdict, before) => {
      queryClient.setQueryData(KEY, before);
      toast.error("Could not save your rating", { description: error.message });
    },
  });

  return {
    title,
    rating: title && ratingOf(ratings.data?.ratings, title),
    loaded: ratings.data !== undefined,
    choose: (verdict: Verdict | undefined) => choice.mutate(verdict),
    // Losing this only means being asked once more.
    markAsked: () => void rememberAsked(title!).catch(() => {}),
  };
}

function VerdictIcon({ verdict, filled }: { verdict: Verdict; filled: boolean }) {
  const fill = filled ? "currentColor" : "none";
  if (verdict === "disliked") return <ThumbsDownIcon aria-hidden="true" className="size-5" fill={fill} />;
  if (verdict === "liked") return <ThumbsUpIcon aria-hidden="true" className="size-5" fill={fill} />;
  return (
    <span aria-hidden="true" className="flex">
      <ThumbsUpIcon className="size-5" fill={fill} />
      <ThumbsUpIcon className="-ml-1.5 size-5" fill={fill} />
    </span>
  );
}
