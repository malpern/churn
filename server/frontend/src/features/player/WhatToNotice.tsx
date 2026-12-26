import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";

import { fetchLibrary } from "@/api/client";
import { Button } from "@/components/ui/button";
import { PROBLEMS, useTitleNotes } from "@/features/movie/TitleNotes";
import { cn } from "@/lib/utils";

/** A frame shorter than this has no room to read in, as on a phone held upright. */
const ROOM_TO_READ_PX = 360;

/**
 * What to look and listen for, over the paused film. Mounted only while the
 * film is paused, so it goes when the film goes on. It opens inside the player's
 * frame rather than in a popover, which full screen would hide; or in `below`,
 * under the player, when the frame is too small to read in.
 */
export function WhatToNotice({ itemId, below }: { itemId: string; below: HTMLElement | null }) {
  const library = useQuery({ queryKey: ["library"], queryFn: fetchLibrary, staleTime: 60_000 });
  const film = library.data?.items.find(({ id, type }) => id === itemId && type === "Movie");
  const { data, ask, writing } = useTitleNotes(film?.tmdbId);
  const [open, setOpen] = useState<"over" | "below" | false>(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);

  if (!data) return null;
  const canAsk = !writing && !data.why && (data.state === "ready" || data.state === "unavailable");
  // Nothing comes up over a film only to say that there is nothing.
  if (!open && !writing && !canAsk && data.notice.length === 0) return null;
  const problem = ask.isError ? PROBLEMS.unavailable : PROBLEMS[data.state];

  const reading = open ? (
    <section
      id="what-to-notice"
      aria-label="What to notice"
      aria-busy={writing}
      className={cn(
        "motion-overlay-fade pointer-events-auto flex min-h-0 w-full flex-col gap-3 text-sm",
        open === "over" && "overflow-y-auto rounded-lg bg-background/95 p-4 shadow-lg",
      )}
    >
      {data.notice.length > 0 ? (
        <dl className="flex flex-col gap-3">
          {data.notice.map(({ heading, text }) => (
            <div key={heading}>
              <dt className="font-medium">{heading}</dt>
              <dd className="text-muted-foreground">{text}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {writing ? (
        <p role="status" className="text-muted-foreground motion-safe:animate-pulse">
          {data.why ? "Writing…" : "Reading about it…"}
        </p>
      ) : problem ? (
        <p role="status" className="text-muted-foreground">{problem}</p>
      ) : data.notice.length === 0 ? (
        <p role="status" className="text-muted-foreground">Claude had nothing to point out in this one.</p>
      ) : data.source ? (
        <p className="text-xs text-muted-foreground">Written by Claude from {data.source.name}. It can be wrong.</p>
      ) : null}
    </section>
  ) : null;

  return (
    <div className="motion-overlay-fade pointer-events-none absolute bottom-19 left-5 z-20 flex max-h-[calc(100%-6rem)] w-90 max-w-[calc(100%-2.5rem)] flex-col items-start gap-2">
      {open === "below" && below ? createPortal(reading, below) : reading}
      <Button
        ref={button}
        type="button"
        variant="outline"
        className="pointer-events-auto h-11 shrink-0 px-4 shadow-lg"
        aria-expanded={open !== false}
        aria-controls={open ? "what-to-notice" : undefined}
        onClick={() => {
          if (!open && canAsk) ask.mutate();
          const frame = button.current?.closest(".churn-player-frame");
          const small = !document.fullscreenElement && (frame?.clientHeight ?? Infinity) < ROOM_TO_READ_PX;
          setOpen(open ? false : small && below ? "below" : "over");
        }}
      >
        What to notice
      </Button>
    </div>
  );
}
