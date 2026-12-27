import { useQuery } from "@tanstack/react-query";
import { UserIcon } from "lucide-react";

import { fetchDirectors } from "@/api/client";
import type { DirectorSummary } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { ShelfScroller } from "@/features/library/LibraryGrid";
import { openAtTop } from "@/features/person/CastStrip";
import { storyHash } from "@/hooks/use-hash-route";

/** An older server has none, and answers with an error. */
export function useDirectors() {
  return useQuery({ queryKey: ["directors"], queryFn: fetchDirectors, staleTime: 10 * 60_000 });
}

/** Directors to browse on Find Something New, each shown by films people know, and opening that director's story. */
export function DirectorsShelf() {
  const directors = useDirectors().data?.directors ?? [];
  if (directors.length === 0) return null;
  return (
    <section aria-labelledby="directors-heading" className="flex min-w-0 flex-col gap-4">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="directors-heading" className="font-heading text-xl font-semibold tracking-tight">Directors</h2>
        <a
          href="#/directors"
          onClick={openAtTop}
          aria-label="See all directors"
          className="rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          See all
        </a>
      </div>
      <ShelfScroller label="Directors">
        {directors.map((director) => (
          <li key={director.id} className="w-60 shrink-0 sm:w-64"><DirectorCard director={director} /></li>
        ))}
      </ShelfScroller>
    </section>
  );
}

/** Three films first, as they are better known than the name. An older story without them has its portrait. */
export function DirectorCard({ director, showsLine = false }: { director: DirectorSummary; showsLine?: boolean }) {
  const { films = [] } = director;
  return (
    <a
      href={storyHash(director.id)}
      onClick={openAtTop}
      className="motion-poster-card flex h-full flex-col overflow-hidden rounded-xl border bg-card outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex aspect-[2/1] gap-0.5 overflow-hidden bg-muted">
        {films.length > 0
          ? films.map((film) => (
            <MotionImage key={film.title} src={film.imageUrl} alt="" loading="lazy" className="h-full min-w-0 flex-1 object-cover" />
          ))
          : director.imageUrl
            ? <MotionImage src={director.imageUrl} alt="" loading="lazy" className="size-full object-cover object-[50%_20%]" />
            : <UserIcon className="m-auto size-8 text-muted-foreground" aria-hidden="true" />}
      </span>
      <span className="flex flex-col gap-1 p-4">
        {films.length > 0 ? <span className="text-sm leading-snug font-medium text-balance">{films.map(({ title }) => title).join(", ")}</span> : null}
        <span className={films.length > 0 ? "text-sm text-muted-foreground" : "font-medium"}>{director.title}</span>
        {showsLine && director.subtitle ? <span className="text-sm text-muted-foreground text-balance">{director.subtitle}</span> : null}
      </span>
    </a>
  );
}
