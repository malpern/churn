import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BookmarkIcon } from "lucide-react";

import { fetchLibrary } from "@/api/client";
import type { SearchResult } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ShelfScroller } from "@/features/library/LibraryGrid";
import { SearchResultCard } from "@/features/search/SearchResultCard";
import { useTitleRequests } from "@/features/search/use-title-requests";
import { movieHash, showHash } from "@/hooks/use-hash-route";
import { posterImageProps } from "@/lib/poster-image";

import { useWatchLater, useWatchLaterList } from "./use-watch-later";

interface TitleOnPage extends Pick<SearchResult, "kind" | "title" | "year" | "overview" | "imageUrl" | "tmdbId"> {
  /** TMDB's id for a movie, TVDB's for a series. Without one it can't be saved. */
  id?: number;
}

/** Saves the title whose page this is. */
export function WatchLaterButton({ title: { id, ...title } }: { title: TitleOnPage }) {
  if (id === undefined) return null;
  return (
    <SaveButton
      result={{
        ...title,
        key: `${title.kind}:${id}`,
        service: title.kind === "movie" ? "radarr" : "sonarr",
        ...(title.kind === "movie" ? {} : { tvdbId: id }),
        inLibrary: true,
      }}
    />
  );
}

function SaveButton({ result }: { result: SearchResult }) {
  const { loaded, saved, toggle } = useWatchLater(result);
  if (!loaded) return null;
  return (
    <Button variant="outline" className="h-12 px-5 text-base" aria-pressed={saved} onClick={toggle}>
      <BookmarkIcon data-icon="inline-start" className={saved ? "fill-current text-primary" : undefined} />
      Watch Later
    </Button>
  );
}

/** What the signed-in person means to watch. Not there at all until something is saved. */
export function WatchLaterShelf() {
  const items = useWatchLaterList().data?.items ?? [];
  const [chosen, setChosen] = useState<SearchResult>();
  // Taking the last one off from its own window leaves that window open.
  if (items.length === 0 && !chosen) return null;
  return (
    <section aria-labelledby="watch-later-heading" className="flex flex-col gap-4">
      <div className="flex items-baseline gap-3">
        <h2 id="watch-later-heading" className="font-heading text-xl font-semibold tracking-tight">Watch Later</h2>
        <span className="text-sm text-muted-foreground">{items.length}</span>
      </div>
      <ShelfScroller label="Watch Later">
        {items.map((item) => (
          <li key={item.key} className="w-[clamp(132px,13vw,200px)] shrink-0 snap-start">
            <Poster item={item} onChoose={() => setChosen(item)} />
          </li>
        ))}
      </ShelfScroller>
      <Dialog open={chosen !== undefined} onOpenChange={(open) => { if (!open) setChosen(undefined); }}>
        <DialogContent className="max-w-72 border-0 bg-transparent p-0 shadow-none ring-0 sm:max-w-80" showCloseButton={false}>
          <DialogTitle className="sr-only">{chosen?.title}</DialogTitle>
          <DialogDescription className="sr-only">Not in the library yet</DialogDescription>
          {chosen ? <NotOwned result={chosen} /> : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

const poster =
  "group flex w-full flex-col gap-2 rounded-lg text-left motion-poster-card focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";

function Poster({ item, onChoose }: { item: SearchResult; onChoose: () => void }) {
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
          {[item.year, item.inLibrary === false && !href ? "Not in library" : undefined].filter(Boolean).join(" · ")}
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
  if (!owned) return undefined;
  return movie ? movieHash("jellyfin", owned.id) : showHash("jellyfin", owned.id);
}

/** A title that has no page yet, as search shows it: request it, see its trailer, or take it off the list. */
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
