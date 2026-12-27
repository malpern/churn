import { useState } from "react";
import { BookmarkIcon } from "lucide-react";

import type { SearchResult } from "@/api/types";
import { Button } from "@/components/ui/button";
import { PosterShelf } from "@/features/search/PosterShelf";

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
  const [isOpen, setIsOpen] = useState(false);
  // Taking the last one off from its own window leaves that window open.
  if (items.length === 0 && !isOpen) return null;
  return (
    <section aria-labelledby="watch-later-heading" className="flex flex-col gap-4">
      <div className="flex items-baseline gap-3">
        <h2 id="watch-later-heading" className="font-heading text-xl font-semibold tracking-tight">Watch Later</h2>
        <span className="text-sm text-muted-foreground">{items.length}</span>
      </div>
      <PosterShelf label="Watch Later" items={items} onOpenChange={setIsOpen} />
    </section>
  );
}
