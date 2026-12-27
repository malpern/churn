import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { fetchLibrary } from "@/api/client";
import type { SearchResult } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ShelfScroller } from "@/features/library/LibraryGrid";
import { SearchResultCard } from "@/features/search/SearchResultCard";
import { useTitleRequests } from "@/features/search/use-title-requests";
import { movieHash, showHash } from "@/hooks/use-hash-route";
import { posterImageProps } from "@/lib/poster-image";

/** Posters of titles that may or may not be in the library: one that is opens its page, any other a window to get it from. */
export function PosterShelf({ label, items, watched = [], onOpenChange }: {
  label: string;
  items: SearchResult[];
  /** Keys of those the signed-in person has seen. */
  watched?: string[];
  /** Whether the window is open, for a shelf that may empty behind it. */
  onOpenChange?: (open: boolean) => void;
}) {
  const [chosen, setChosen] = useState<SearchResult>();
  const choose = (item: SearchResult | undefined) => {
    setChosen(item);
    onOpenChange?.(item !== undefined);
  };
  return (
    <>
      <ShelfScroller label={label}>
        {items.map((item) => (
          <li key={item.key} className="w-[clamp(132px,13vw,200px)] shrink-0 snap-start">
            <Poster item={item} watched={watched.includes(item.key)} onChoose={() => choose(item)} />
          </li>
        ))}
      </ShelfScroller>
      <Dialog open={chosen !== undefined} onOpenChange={(open) => { if (!open) choose(undefined); }}>
        <DialogContent className="max-w-72 border-0 bg-transparent p-0 shadow-none ring-0 sm:max-w-80" showCloseButton={false}>
          <DialogTitle className="sr-only">{chosen?.title}</DialogTitle>
          <DialogDescription className="sr-only">Not in the library yet</DialogDescription>
          {chosen ? <NotOwned result={chosen} /> : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

const poster =
  "group flex w-full flex-col gap-2 rounded-lg text-left motion-poster-card focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";

function Poster({ item, watched, onChoose }: { item: SearchResult; watched: boolean; onChoose: () => void }) {
  const href = useOwnedHref(item);
  const content = (
    <>
      <span data-poster-art className="relative block aspect-[2/3] overflow-hidden rounded-lg bg-secondary">
        {item.imageUrl ? (
          <MotionImage
            src={item.imageUrl}
            {...posterImageProps(item.imageUrl, "200px")}
            alt=""
            loading="lazy"
            className="size-full object-cover"
          />
        ) : null}
      </span>
      <span className="flex flex-col">
        <span className="truncate text-sm font-medium">{item.title}</span>
        <span className="text-xs text-muted-foreground">
          {[item.year, watched ? "Watched" : item.inLibrary === false && !href ? "Not in library" : undefined].filter(Boolean).join(" · ")}
        </span>
      </span>
    </>
  );
  return href ? (
    <a href={href} className={poster}>{content}</a>
  ) : (
    <button type="button" onClick={onChoose} className={poster}>{content}</button>
  );
}

/** The page of a title in the library. */
function useOwnedHref(item: SearchResult): string | undefined {
  const { data } = useQuery({ queryKey: ["library"], queryFn: fetchLibrary, staleTime: 60_000 });
  const movie = item.kind === "movie";
  const owned = data?.items.find((entry) =>
    movie ? entry.type === "Movie" && entry.tmdbId === item.tmdbId : entry.type === "Series" && entry.tvdbId === item.tvdbId);
  if (owned) return movie ? movieHash("jellyfin", owned.id) : showHash("jellyfin", owned.id);
  // On its way: Radarr has it before Jellyfin does.
  return item.radarrId === undefined ? undefined : movieHash("radarr", String(item.radarrId));
}

/** A title that has no page yet, as search shows it: request it, see its trailer, or save it for later. */
function NotOwned({ result }: { result: SearchResult }) {
  const requests = useTitleRequests();
  return (
    <SearchResultCard
      result={result}
      onRequest={requests.onRequest}
      requesting={requests.requestingKey === result.key}
      requestDisabled={requests.requestDisabled}
      requestHref={requests.requestLinks[result.key]}
      requestError={requests.requestErrors[result.key]}
    />
  );
}
