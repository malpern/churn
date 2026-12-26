import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SparklesIcon } from "lucide-react";

import { askForFilmIdeas, fetchFilmIdeas } from "@/api/client";
import { Button } from "@/components/ui/button";
import { SearchResultCard } from "@/features/search/SearchResultCard";
import { useRecommendationPreferences } from "@/features/search/use-recommendation-preferences";
import { useTitleRequests } from "@/features/search/use-title-requests";

const PROBLEMS: Record<string, string> = {
  limit: "This month’s limit for Claude is used up.",
  refused: "Claude no longer accepts Churn’s key. An administrator can fix it in Settings.",
  unavailable: "Claude couldn’t answer just now. Try again in a while.",
};

/**
 * What to watch after this, and why. Claude is asked only when someone asks,
 * and the answer is kept, so it is already there next time. Hidden unless an
 * administrator has connected Claude and switched it on.
 */
export function FilmIdeas({ tmdbId }: { tmdbId: number }) {
  const queryClient = useQueryClient();
  const requests = useTitleRequests();
  const taste = useRecommendationPreferences();
  const queryKey = ["film-ideas", tmdbId];
  const { data } = useQuery({ queryKey, queryFn: () => fetchFilmIdeas(tmdbId), staleTime: 10 * 60_000 });
  const ask = useMutation({
    mutationFn: () => askForFilmIdeas(tmdbId),
    onSuccess: (answer) => queryClient.setQueryData(queryKey, answer),
  });
  if (!data || data.state === "off") return null;
  const problem = ask.isError ? PROBLEMS.unavailable : PROBLEMS[data.state];
  return (
    <section aria-labelledby="ideas-heading" aria-busy={ask.isPending} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="ideas-heading" className="font-heading text-xl font-semibold tracking-tight">Where to go next</h2>
        <p className="text-sm text-muted-foreground">
          {data.ideas.length > 0 ? "Suggested by Claude, which can be wrong" : "Films connected to this one, and how"}
        </p>
      </div>
      {data.ideas.length > 0 ? (
        <ul className="grid grid-cols-2 gap-6 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
          {data.ideas.map(({ reason, result }) => (
            <li key={result.key} className="flex flex-col gap-2">
              <SearchResultCard
                result={result}
                onRequest={requests.onRequest}
                requesting={requests.requestingKey === result.key}
                requestDisabled={requests.requestDisabled}
                requestHref={requests.requestLinks[result.key]}
                requestError={requests.requestErrors[result.key]}
                favorite={taste.isFavorite(result)}
                onToggleFavorite={taste.toggleFavorite}
              />
              <p className="text-sm text-muted-foreground">{reason}</p>
            </li>
          ))}
        </ul>
      ) : (
        <div className="flex flex-wrap items-center gap-4">
          <Button variant="outline" disabled={ask.isPending} onClick={() => ask.mutate()}>
            <SparklesIcon data-icon="inline-start" />
            {ask.isPending ? "Thinking…" : "Ask Claude"}
          </Button>
          <p role="status" className="text-sm text-muted-foreground">
            {ask.isPending ? "This can take half a minute." : problem}
          </p>
        </div>
      )}
    </section>
  );
}
