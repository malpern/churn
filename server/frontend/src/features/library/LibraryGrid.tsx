import { useState } from "react";
import { ChevronRightIcon } from "lucide-react";

import { MotionImage } from "@/components/MotionImage";
import { Skeleton } from "@/components/ui/skeleton";
import type { LibraryEntry } from "@/features/library/library-entries";
import { entryHref, entryTitle } from "@/features/library/library-entries";

export function LibraryGrid({ entries, newlyReady }: { entries: LibraryEntry[]; newlyReady: ReadonlySet<string> }) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(clamp(140px,13vw,220px),1fr))] gap-x-5 gap-y-6">
      {entries.map((entry) => (
        <li key={entry.key}>
          <LibraryCard entry={entry} ready={newlyReady.has(entry.key)} />
        </li>
      ))}
    </ul>
  );
}

/** At most this many posters on a Home shelf; the rest are behind "See all". */
const SHELF_LIMIT = 40;

/**
 * A row of one kind of title on Home, as the iPhone and iPad have: posters
 * that scroll sideways, and the full grid one step away.
 */
export function LibraryShelf({
  id,
  title,
  entries,
  newlyReady,
  seeAllHref,
}: {
  id: string;
  title: string;
  entries: LibraryEntry[];
  newlyReady: ReadonlySet<string>;
  seeAllHref: string;
}) {
  if (entries.length === 0) return null;
  const shown = entries.slice(0, SHELF_LIMIT);
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4">
      <div className="flex items-baseline gap-3">
        <h2 id={id} className="font-heading text-xl font-semibold tracking-tight">
          <a href={seeAllHref} className="group inline-flex items-center gap-1 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {title}
            <ChevronRightIcon aria-hidden className="size-5 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-primary motion-reduce:transition-none" />
          </a>
        </h2>
        <span className="text-sm text-muted-foreground">{entries.length}</span>
        <a
          href={seeAllHref}
          className="ml-auto text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          See all
        </a>
      </div>
      <ul className="-mx-1 flex snap-x gap-5 overflow-x-auto px-1 pt-1 pb-2">
        {shown.map((entry) => (
          <li key={entry.key} className="w-[clamp(132px,13vw,200px)] shrink-0 snap-start">
            <LibraryCard entry={entry} ready={newlyReady.has(entry.key)} />
          </li>
        ))}
      </ul>
    </section>
  );
}

export function LibraryShelfSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-6 w-28" />
      <div className="flex gap-5 overflow-hidden">
        {Array.from({ length: 8 }).map((_, index) => (
          <Skeleton key={index} className="aspect-[2/3] w-[clamp(132px,13vw,200px)] shrink-0 rounded-lg" />
        ))}
      </div>
    </div>
  );
}

export function LibraryGridSkeleton() {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(clamp(140px,13vw,220px),1fr))] gap-x-5 gap-y-6">
      {Array.from({ length: 12 }).map((_, index) => (
        <Skeleton key={index} className="aspect-[2/3] w-full rounded-lg" />
      ))}
    </div>
  );
}

function LibraryCard({ entry, ready }: { entry: LibraryEntry; ready: boolean }) {
  const title = entryTitle(entry) || "Untitled";
  const imageUrl =
    entry.library?.imageUrl ?? entry.requested?.imageUrl ?? entry.activity?.imageUrl;
  const href = entryHref(entry);
  const [failedPosterUrl, setFailedPosterUrl] = useState<string | null>(null);
  const showPoster = Boolean(imageUrl) && failedPosterUrl !== imageUrl;

  const poster = (
    <div data-poster-art className="relative aspect-[2/3] overflow-hidden rounded-lg bg-muted">
      {showPoster ? (
        <MotionImage
          src={imageUrl}
          alt={`${title} poster`}
          loading="lazy"
          className="size-full object-cover"
          onError={() => setFailedPosterUrl(imageUrl ?? null)}
        />
      ) : (
        <div className="flex size-full items-center justify-center px-3">
          <span className="line-clamp-4 text-center text-sm font-medium text-balance">
            {title}
          </span>
        </div>
      )}
      {ready ? (
        <span
          role="status"
          className="motion-ready absolute top-2 left-2 rounded-full bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground shadow-md"
        >
          Ready to play
        </span>
      ) : null}
    </div>
  );

  const className =
    "group block rounded-lg focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";

  if (!href) {
    return <div className={className}>{poster}</div>;
  }

  return (
    <a href={href} data-library-title className={`${className} motion-poster-card`}>
      {poster}
    </a>
  );
}
