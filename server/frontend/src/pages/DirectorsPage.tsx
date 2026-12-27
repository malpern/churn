import { ChevronLeftIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { openAtTop } from "@/features/person/CastStrip";
import { DirectorCard, useDirectors } from "@/features/stories/Directors";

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
      <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {query.data?.directors.map((director) => (
          <li key={director.id}><DirectorCard director={director} showsLine /></li>
        ))}
      </ul>
    </div>
  );
}
