import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClapperboardIcon, ExternalLinkIcon, Loader2Icon } from "lucide-react";

import { askForTrailer, fetchTrailer } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

export interface TrailerOf {
  kind: "movie" | "show";
  title: string;
  tmdbId?: number;
  /** The library's id, another way to find a show's trailer. */
  itemId?: string;
}

const youtube = (id: string) => `https://www.youtube.com/watch?v=${id}`;

/**
 * A title's trailer, played here when churn can fetch it and otherwise opened
 * in YouTube. Nothing at all for a title without one.
 */
export function TrailerButton({ of }: { of: TrailerOf }) {
  const [open, setOpen] = useState(false);
  const { data } = useQuery({
    queryKey: ["trailer", of.kind, of.tmdbId, of.itemId],
    queryFn: () => fetchTrailer(of),
    enabled: of.tmdbId !== undefined || of.itemId !== undefined,
    staleTime: 60 * 60_000,
    retry: false,
  });
  // Fetched while the page is read, so it is here when it's wanted. Not for a page only passed through.
  const { kind, tmdbId, itemId } = of;
  const canFetch = data?.file === "available";
  useEffect(() => {
    if (!canFetch) return;
    const timer = setTimeout(() => {
      askForTrailer({ kind, tmdbId, itemId }, "early").catch(() => {});
    }, 1000);
    return () => clearTimeout(timer);
  }, [canFetch, kind, tmdbId, itemId]);
  if (!data?.youtubeId) return null;
  const label = <><ClapperboardIcon data-icon="inline-start" />Trailer</>;
  if (data.file === "off") {
    return (
      <Button asChild variant="outline" className="h-12 px-5 text-base">
        <a href={youtube(data.youtubeId)} target="_blank" rel="noreferrer">{label}</a>
      </Button>
    );
  }
  return (
    <>
      <Button variant="outline" className="h-12 px-5 text-base" onClick={() => setOpen(true)}>{label}</Button>
      <TrailerDialog of={of} open={open} onOpenChange={setOpen} />
    </>
  );
}

/** Asks for the trailer when it opens, and plays it once it is here. */
export function TrailerDialog({ of, open, onOpenChange }: { of: TrailerOf; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 overflow-hidden border-0 bg-black p-0 text-white sm:max-w-5xl">
        <DialogTitle className="sr-only">{of.title} trailer</DialogTitle>
        <DialogDescription className="sr-only">Plays the trailer</DialogDescription>
        {open ? <Trailer of={of} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function Trailer({ of }: { of: TrailerOf }) {
  const [broken, setBroken] = useState(false);
  const [isSlow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 1000);
    return () => clearTimeout(timer);
  }, []);
  const { data, isError } = useQuery({
    queryKey: ["trailer-file", of.kind, of.tmdbId, of.itemId],
    queryFn: () => askForTrailer(of),
    refetchInterval: (query) => (query.state.data?.file === "fetching" ? 700 : false),
    // Asked afresh each time: churn keeps only the trailers watched lately.
    gcTime: 0,
    retry: false,
  });
  if (data?.fileUrl && !broken) {
    return (
      <video
        src={data.fileUrl}
        className="aspect-video w-full bg-black"
        controls
        autoPlay
        playsInline
        aria-label={`${of.title} trailer`}
        onError={() => setBroken(true)}
      />
    );
  }
  const over = isError || broken || (data !== undefined && data.file !== "fetching");
  return (
    <Stage>
      {!over ? (
        <Loader2Icon
          className={`size-8 animate-spin transition-opacity ${isSlow ? "opacity-70" : "opacity-0"}`}
          role="status"
          aria-label="Getting the trailer"
        />
      ) : data?.youtubeId ? (
        <>
          <p role="status">{data.file === "off" ? "This trailer is on YouTube." : "This trailer won’t play here right now."}</p>
          <Button asChild variant="secondary">
            <a href={youtube(data.youtubeId)} target="_blank" rel="noreferrer">
              Watch on YouTube
              <ExternalLinkIcon data-icon="inline-end" />
            </a>
          </Button>
        </>
      ) : (
        <p role="status">{isError ? "Churn couldn’t get this trailer. Try again in a while." : "There’s no trailer for this one."}</p>
      )}
    </Stage>
  );
}

function Stage({ children }: { children: ReactNode }) {
  return <div className="flex aspect-video w-full flex-col items-center justify-center gap-4 px-6 text-center text-sm">{children}</div>;
}
