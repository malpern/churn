import { ChevronLeftIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { openAtTop } from "@/features/person/CastStrip";
import { Portrait, useDirectors } from "@/features/stories/Directors";
import { storyHash } from "@/hooks/use-hash-route";

/** Twenty directors, each a way into a short read about their films. */
export function DirectorsPage() {
  const query = useDirectors();
  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
        <a href="#/search" onClick={openAtTop} className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeftIcon className="size-4" aria-hidden="true" />
          Find Something New
        </a>
        <h1 className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl">Directors</h1>
        <p className="max-w-prose text-muted-foreground">What makes their films theirs, where to start, and who they learned from.</p>
      </header>
      {query.isLoading ? <Skeleton className="h-96 w-full rounded-xl" /> : null}
      {query.error && !query.data ? (
        <div role="alert" className="flex flex-col items-start gap-3">
          <p>The directors didn’t load.</p>
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Try again</Button>
        </div>
      ) : null}
      <ul className="grid grid-cols-2 gap-x-5 gap-y-8 sm:grid-cols-3 lg:grid-cols-5">
        {query.data?.directors.map((director) => (
          <li key={director.id}>
            <a
              href={storyHash(director.id)}
              onClick={openAtTop}
              className="group flex flex-col items-center gap-3 rounded-xl text-center outline-none"
            >
              <span className="w-full max-w-40">
                <Portrait imageUrl={director.imageUrl} className="group-focus-visible:ring-2 group-focus-visible:ring-ring" />
              </span>
              <span className="flex flex-col gap-1">
                <span className="font-heading text-lg leading-tight font-semibold tracking-tight">{director.title}</span>
                {director.subtitle ? <span className="text-sm text-muted-foreground text-balance">{director.subtitle}</span> : null}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
