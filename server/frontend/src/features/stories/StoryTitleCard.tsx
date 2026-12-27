import { CheckCheckIcon, CheckIcon, ClockIcon, FilmIcon, Loader2Icon, PlusIcon } from "lucide-react";

import type { SearchResult } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { Button } from "@/components/ui/button";
import { openAtTop } from "@/features/person/CastStrip";
import type { useTitleRequests } from "@/features/search/use-title-requests";
import { movieHash } from "@/hooks/use-hash-route";

import { storyCardId } from "./StoryText";

/** A movie inside a story: poster, facts, and the way to open or get it. */
export function StoryTitleCard({
  result,
  requests,
  watched = false,
  anchor = false,
}: {
  result: SearchResult;
  requests: ReturnType<typeof useTitleRequests>;
  /** By the signed-in person. */
  watched?: boolean;
  /** The card links in the text go to; only one per movie. */
  anchor?: boolean;
}) {
  const requested = requests.requestLinks[result.key];
  const page = result.radarrId === undefined ? requested : movieHash("radarr", String(result.radarrId));
  const requesting = requests.requestingKey === result.key;
  const error = requests.requestErrors[result.key];
  const facts = [
    result.year ? String(result.year) : null,
    result.runtimeMinutes ? `${result.runtimeMinutes} min` : null,
    result.rating && result.rating > 0 ? `${result.rating.toFixed(1)}/10` : null,
  ].filter(Boolean);
  const poster = result.imageUrl ? (
    <MotionImage src={result.imageUrl} alt="" loading="lazy" className="size-full object-cover" />
  ) : (
    <span className="flex size-full items-center justify-center">
      <FilmIcon className="size-6 text-muted-foreground" aria-hidden="true" />
    </span>
  );

  return (
    <article
      id={anchor ? storyCardId(result.key) : undefined}
      tabIndex={anchor ? -1 : undefined}
      aria-label={result.title}
      className="relative flex scroll-mt-24 items-center gap-4 rounded-xl border bg-card p-3 outline-none focus:ring-2 focus:ring-primary"
    >
      <div className="aspect-2/3 w-16 shrink-0 overflow-hidden rounded-md bg-muted sm:w-20">{poster}</div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h3 className="font-heading text-lg leading-snug font-semibold tracking-tight">
          {page ? (
            <a href={page} onClick={openAtTop} className="outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring">
              {result.title}
            </a>
          ) : (
            result.title
          )}
        </h3>
        <p className="text-sm text-muted-foreground tabular-nums">{facts.join(" · ")}</p>
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      </div>
      <div className="shrink-0">
        {watched ? (
          <State icon={<CheckCheckIcon />} label="Watched" />
        ) : result.available ? (
          <State icon={<CheckIcon />} label="In your library" />
        ) : result.inLibrary || requested ? (
          <State icon={<ClockIcon />} label="On Its Way" />
        ) : (
          <Button
            size="sm"
            aria-label={`Get ${result.title}`}
            aria-busy={requesting}
            disabled={requests.requestDisabled}
            onClick={() => requests.onRequest(result)}
          >
            {requesting ? <Loader2Icon data-icon="inline-start" className="animate-spin" /> : <PlusIcon data-icon="inline-start" />}
            {requesting ? "Getting…" : error ? "Try again" : "Get"}
          </Button>
        )}
      </div>
    </article>
  );
}

function State({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <span className="flex items-center gap-1.5 text-sm text-muted-foreground [&_svg]:size-4 [&_svg]:text-primary">
      {icon}
      <span className="max-sm:sr-only">{label}</span>
    </span>
  );
}
