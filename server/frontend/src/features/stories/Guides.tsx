import { useQuery } from "@tanstack/react-query";
import { BookOpenIcon } from "lucide-react";

import { fetchGuides } from "@/api/client";
import type { GuideOffer } from "@/api/types";
import { ShelfScroller } from "@/features/library/LibraryGrid";
import { openAtTop } from "@/features/person/CastStrip";
import { StoryCard } from "@/features/stories/StoryTiles";
import { guideHash } from "@/hooks/use-hash-route";
import { cn } from "@/lib/utils";

const MOST_ON_SHELF = 10;

/** An older server has none, and answers with an error. */
export function useGuides() {
  return useQuery({ queryKey: ["guides"], queryFn: fetchGuides, staleTime: 60_000 });
}

/** On Find Something New: the guides the house has, then a few subjects to try. Nothing with Claude off. */
export function GuidesShelf() {
  const { data } = useGuides();
  if (!data || data.guides.length + data.ideas.length === 0) return null;
  return (
    <section aria-labelledby="guides-heading" className="flex min-w-0 flex-col gap-4">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="guides-heading" className="font-heading text-xl font-semibold tracking-tight">Guides</h2>
        <a
          href="#/guides"
          onClick={openAtTop}
          aria-label="See all guides"
          className="rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          See all
        </a>
      </div>
      <ShelfScroller label="Guides">
        {data.guides.slice(0, MOST_ON_SHELF).map((guide) => (
          <li key={guide.id} className="w-64 shrink-0 sm:w-72">
            <StoryCard story={guide} href={guideHash(guide.id)} />
          </li>
        ))}
        {data.ideas.map((idea) => (
          <li key={idea.id} className="w-44 shrink-0">
            <SubjectCard subject={idea} />
          </li>
        ))}
      </ShelfScroller>
    </section>
  );
}

/** A subject there could be a guide to. Opening it has nothing written; the button on its page does. */
export function SubjectCard({ subject }: { subject: GuideOffer }) {
  const note = subject.state === "ok" ? "Ready to read" : subject.state === "writing" ? "Being written now" : "Not written yet";
  return (
    <a
      href={guideHash(subject.id)}
      onClick={openAtTop}
      className="flex h-full flex-col justify-between gap-3 rounded-xl border bg-card p-4 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
    >
      <span className="font-medium leading-snug text-balance">{subject.title}</span>
      <span className={cn("flex items-center gap-1.5 text-sm", subject.state === "ok" ? "text-primary" : "text-muted-foreground")}>
        {subject.state === "ok" ? <BookOpenIcon className="size-4" aria-hidden="true" /> : null}
        {note}
      </span>
    </a>
  );
}
