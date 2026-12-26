import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon, ExternalLinkIcon } from "lucide-react";

import { fetchRatings } from "@/api/client";
import type { RatingsResponse, Review, Score } from "@/api/types";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/**
 * What critics made of a title: Rotten Tomatoes' score in the heading and a
 * shelf of short quotations, each opening the review it came from. The
 * audience's score joins only when it says something different. Hidden when
 * nothing is known.
 */
export function CriticsShelf({ kind, tmdbId }: { kind: "movie" | "show"; tmdbId: number }) {
  const [open, setOpen] = useState(false);
  const { data } = useQuery({
    queryKey: ["ratings", kind, tmdbId],
    queryFn: () => fetchRatings(kind, tmdbId),
    staleTime: 60 * 60_000,
  });
  if (!data || (!data.critics && !data.audience && data.metacritic === undefined && data.reviews.length === 0)) return null;
  const hasScores = Boolean(data.critics || data.audience || data.metacritic !== undefined);
  return (
    <section aria-labelledby="critics-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="critics-heading" className="font-heading text-xl font-semibold tracking-tight">
          {hasScores ? (
            <button
              type="button"
              onClick={() => setOpen(true)}
              aria-label={`Critics${data.critics ? `, ${spoken(data.critics, "critics")}` : ""}. Show all scores`}
              className="group -mx-2 flex min-h-11 items-center gap-2 rounded-md px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
            >
              Critics
              {data.critics ? <ScoreMark score={data.critics} by="critics" /> : null}
              <ChevronRightIcon className="size-4 text-muted-foreground group-hover:text-foreground" aria-hidden="true" />
            </button>
          ) : (
            "Critics"
          )}
        </h2>
        {data.split && data.audience ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <ScoreMark score={data.audience} by="audience" />
            {splitText(data.split)}
          </p>
        ) : null}
      </div>
      {data.reviews.length > 0 ? (
        <ul className="-mx-1 flex snap-x gap-4 overflow-x-auto px-1 pb-2 [scrollbar-width:thin]">
          {data.reviews.map((review) => (
            <li key={`${review.url} ${review.author ?? ""}`} className="flex w-72 shrink-0 snap-start">
              <ReviewLink review={review} className="rounded-lg border bg-card p-4" clamp />
            </li>
          ))}
        </ul>
      ) : null}
      <RatingsDialog ratings={data} open={open} onOpenChange={setOpen} />
    </section>
  );
}

function RatingsDialog({ ratings, open, onOpenChange }: {
  ratings: RatingsResponse;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Critics and audiences</DialogTitle>
          <DialogDescription>
            {ratings.split ? splitText(ratings.split) : "The share of critics, and of viewers, who liked it."}
          </DialogDescription>
        </DialogHeader>
        <dl className="flex flex-col divide-y">
          {ratings.critics ? <ScoreRow label="Critics" score={ratings.critics} by="critics" /> : null}
          {ratings.audience ? <ScoreRow label="Audience" score={ratings.audience} by="audience" /> : null}
          {ratings.metacritic !== undefined ? (
            <div className="flex items-center justify-between gap-4 py-3">
              <dt>
                Metacritic
                <span className="block text-sm text-muted-foreground">The average of critics’ own scores, out of 100</span>
              </dt>
              <dd className="font-semibold tabular-nums">{ratings.metacritic}</dd>
            </div>
          ) : null}
        </dl>
        {ratings.reviews.length > 0 ? (
          <ul className="flex flex-col divide-y">
            {ratings.reviews.map((review) => (
              <li key={`${review.url} ${review.author ?? ""}`}><ReviewLink review={review} className="py-3" /></li>
            ))}
          </ul>
        ) : null}
        <p className="text-xs text-muted-foreground">
          {ratings.rottenTomatoesUrl ? (
            <>Critics’ and audience scores from <SourceLink name="Rotten Tomatoes" url={ratings.rottenTomatoesUrl} />. </>
          ) : null}
          {ratings.sources.map((source, index) => (
            <span key={source.name}>
              {index > 0 ? ", " : "Data via "}
              <SourceLink {...source} />
            </span>
          ))}
        </p>
      </DialogContent>
    </Dialog>
  );
}

function ScoreRow({ label, score, by }: { label: string; score: Score; by: "critics" | "audience" }) {
  const count = score.count ? `${score.count.toLocaleString()} ${by === "critics" ? "reviews" : "ratings"}, ` : "";
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <dt>
        {label}
        <span className="block text-sm text-muted-foreground">{count}{meaning(score, by)}</span>
      </dt>
      <dd className="text-lg font-semibold"><ScoreMark score={score} by={by} /></dd>
    </div>
  );
}

function ReviewLink({ review, className, clamp = false }: { review: Review; className: string; clamp?: boolean }) {
  const by = [review.author, review.publication].filter(Boolean).join(", ");
  return (
    <a
      href={review.url}
      target="_blank"
      rel="noreferrer"
      className={`group relative flex w-full flex-col justify-between gap-3 outline-none hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring ${className}`}
    >
      <q className={`text-sm leading-relaxed ${clamp ? "line-clamp-5" : ""}`}>{review.text}</q>
      <span className="flex items-center gap-1 text-xs text-muted-foreground group-hover:text-foreground">
        {by}
        <ExternalLinkIcon className="size-3 shrink-0" aria-hidden="true" />
        <span className="sr-only">(opens the review)</span>
      </span>
    </a>
  );
}

function SourceLink({ name, url }: { name: string; url: string }) {
  return <a href={url} target="_blank" rel="noreferrer" className="underline underline-offset-4">{name}</a>;
}

function ScoreMark({ score, by }: { score: Score; by: "critics" | "audience" }) {
  const image = by === "critics" ? (score.fresh ? "fresh" : "rotten") : score.fresh ? "popcorn" : "spilled";
  return (
    <span className="inline-flex items-center gap-1.5 tabular-nums" role="img" aria-label={spoken(score, by)}>
      <img src={`/ratings/${image}.svg`} alt="" className="size-[1.1em] object-contain" />
      {score.score}%
    </span>
  );
}

function spoken(score: Score, by: "critics" | "audience"): string {
  return `${score.score}% of ${by === "critics" ? "critics" : "viewers"} liked it`;
}

function meaning(score: Score, by: "critics" | "audience"): string {
  if (by === "critics") return score.fresh ? "fresh: 60% or more liked it" : "rotten: fewer than 60% liked it";
  return score.fresh ? "60% or more liked it" : "fewer than 60% liked it";
}

function splitText(split: "audience" | "critics"): string {
  return split === "audience" ? "Audiences liked it more than critics" : "Critics liked it more than audiences";
}
