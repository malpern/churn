import { useQuery } from "@tanstack/react-query";

import { fetchGuides, fetchMovieGuides } from "@/api/client";
import type { GuideOffer } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { ShelfScroller } from "@/features/library/LibraryGrid";
import { openAtTop } from "@/features/person/CastStrip";
import { StoryCard } from "@/features/stories/StoryTiles";
import { guideHash, storyHash } from "@/hooks/use-hash-route";
import { cn } from "@/lib/utils";

const MOST_ON_SHELF = 20;

/** An older server has none, and answers with an error. */
export function useGuides() {
  return useQuery({ queryKey: ["guides"], queryFn: fetchGuides, staleTime: 60_000 });
}

/** On Find Something New: the guides the house has, then a few subjects to try. */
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
          <li key={guide.id} className="w-56 shrink-0 sm:w-64">
            <SubjectCard subject={guide} />
          </li>
        ))}
        {data.ideas.map((idea) => (
          <li key={idea.id} className="w-56 shrink-0 sm:w-64">
            <SubjectCard subject={idea} />
          </li>
        ))}
      </ShelfScroller>
    </section>
  );
}

/** On a movie's page: the guides, directors and stories that recommend it. */
export function MovieGuides({ tmdbId }: { tmdbId: number }) {
  // An older server has none, and answers with an error.
  const { data } = useQuery({ queryKey: ["movie-guides", tmdbId], queryFn: () => fetchMovieGuides(tmdbId), staleTime: 10 * 60_000 });
  if (!data || data.guides.length + data.stories.length === 0) return null;
  return (
    <section aria-labelledby="movie-guides-heading" className="flex min-w-0 flex-col gap-4">
      <h2 id="movie-guides-heading" className="font-heading text-xl font-semibold tracking-tight">Guides and Stories</h2>
      <ShelfScroller label="Guides and stories with this movie">
        {data.guides.map((guide) => (
          <li key={guide.id} className="w-64 shrink-0 sm:w-72"><StoryCard story={guide} href={guideHash(guide.id)} /></li>
        ))}
        {data.stories.map((story) => (
          <li key={story.id} className="w-64 shrink-0 sm:w-72"><StoryCard story={story} href={storyHash(story.id)} /></li>
        ))}
      </ShelfScroller>
    </section>
  );
}

/** A subject, by a still from one of its films. Opening it asks Claude for nothing. */
export function SubjectCard({ subject, isLarge = false }: { subject: Subject; isLarge?: boolean }) {
  return (
    <a
      href={guideHash(subject.id)}
      onClick={openAtTop}
      className={cn(
        "motion-poster-card relative flex w-full items-end overflow-hidden rounded-xl bg-muted outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        isLarge ? "aspect-4/3 sm:aspect-21/9" : "aspect-3/2",
      )}
    >
      {subject.imageUrl ? (
        <MotionImage src={subject.imageUrl} alt="" loading="lazy" className="absolute inset-0 size-full object-cover" />
      ) : null}
      <span className={cn("relative flex w-full flex-col gap-1 bg-linear-to-t from-black/80 via-black/45 to-transparent text-white", isLarge ? "p-5 pt-20 sm:p-7 sm:pt-24" : "p-3 pt-10")}>
        <span className={cn("font-heading leading-tight font-semibold tracking-tight text-balance", isLarge ? "text-2xl sm:text-4xl" : "text-base")}>
          {subject.title}
        </span>
        {isLarge && subject.subtitle ? <span className="text-base text-white/85 text-pretty sm:text-lg">{subject.subtitle}</span> : null}
      </span>
    </a>
  );
}

type Subject = Pick<GuideOffer, "id" | "title" | "subtitle" | "imageUrl">;

/** At the end of every guide, so that there is always somewhere to go next. */
export function KeepExploring({ subjects }: { subjects: GuideOffer[] }) {
  if (subjects.length === 0) return null;
  return (
    <section aria-labelledby="keep-exploring" className="mt-8 flex flex-col gap-4">
      <h2 id="keep-exploring" className="font-heading text-2xl font-semibold tracking-tight">Keep Exploring</h2>
      <ul className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {subjects.map((subject) => <li key={subject.id}><SubjectCard subject={subject} /></li>)}
      </ul>
    </section>
  );
}
