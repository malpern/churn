import { useQuery } from "@tanstack/react-query";
import { UserIcon } from "lucide-react";

import { fetchDirectors } from "@/api/client";
import { MotionImage } from "@/components/MotionImage";
import { ShelfScroller } from "@/features/library/LibraryGrid";
import { openAtTop } from "@/features/person/CastStrip";
import { storyHash } from "@/hooks/use-hash-route";
import { cn } from "@/lib/utils";

/** An older server has none, and answers with an error. */
export function useDirectors() {
  return useQuery({ queryKey: ["directors"], queryFn: fetchDirectors, staleTime: 10 * 60_000 });
}

/** Faces to browse on Find Something New, each opening that director's story. */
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
          <li key={director.id} className="w-24 shrink-0 sm:w-28">
            <a
              href={storyHash(director.id)}
              onClick={openAtTop}
              className="group flex flex-col items-center gap-2 rounded-lg text-center outline-none"
            >
              <Portrait imageUrl={director.imageUrl} className="group-focus-visible:ring-2 group-focus-visible:ring-ring" />
              <span className="text-sm leading-tight font-medium text-balance">{director.title}</span>
            </a>
          </li>
        ))}
      </ShelfScroller>
    </section>
  );
}

export function Portrait({ imageUrl, className }: { imageUrl?: string; className?: string }) {
  return (
    <span className={cn("motion-poster-card flex aspect-square w-full items-center justify-center overflow-hidden rounded-full bg-muted", className)}>
      {imageUrl ? (
        // Portraits are tall, with the face in the upper half.
        <MotionImage src={imageUrl} alt="" loading="lazy" className="size-full object-cover object-[50%_20%]" />
      ) : (
        <UserIcon className="size-8 text-muted-foreground" aria-hidden="true" />
      )}
    </span>
  );
}
