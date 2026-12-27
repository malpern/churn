import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeftIcon } from "lucide-react";

import { ApiClientError, askForGuide, fetchGuide, fetchGuideFilms } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { PROBLEMS } from "@/features/movie/TitleNotes";
import { openAtTop } from "@/features/person/CastStrip";
import { takeAsk } from "@/features/stories/guide-asks";
import { KeepExploring } from "@/features/stories/Guides";
import { SubjectFilms, SubjectHeader } from "@/features/stories/SubjectFilms";
import { cn } from "@/lib/utils";
import { Story } from "@/pages/StoryPage";

/**
 * A subject: its films at once, or its guide when there is one, followed
 * section by section while Claude writes it.
 */
export function GuidePage({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const queryKey = ["guide", id];
  const { data, error, isLoading, refetch } = useQuery({
    queryKey,
    queryFn: () => fetchGuide(id),
    staleTime: (query) => (query.state.data?.state === "ok" ? 10 * 60_000 : 0),
    refetchInterval: (query) => (query.state.data?.state === "writing" ? 1000 : false),
  });
  // Asked for once each time the page opens. When the guide is finished these
  // are arranged differently, and must not be under somebody reading.
  const films = useQuery({ queryKey: ["guide-films", id], queryFn: () => fetchGuideFilms(id), staleTime: Infinity, gcTime: 0 });
  const page = films.data?.films;
  const opensWithFilms = page?.imageUrl !== undefined;
  const ask = useMutation({
    mutationFn: () => askForGuide(id),
    onSuccess: async (answer) => {
      // An answer from before asking must not arrive after this one and undo it.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, answer);
    },
  });
  const started = useRef(false);
  const { mutate } = ask;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (takeAsk(id)) mutate();
  }, [id, mutate]);

  const state = data?.state;
  const writing = ask.isPending || state === "writing";
  // Sections fade in only for someone who watched them being written.
  const watched = useRef(false);
  useEffect(() => {
    if (writing) watched.current = true;
    else if (watched.current && state === "ok") {
      void queryClient.invalidateQueries({ queryKey: ["guides"] });
      void queryClient.invalidateQueries({ queryKey: ["search"] });
    }
  }, [queryClient, state, writing]);

  /** Something that went wrong before is only worth mentioning to whoever just tried. */
  const asked = ask.isError || watched.current;

  const gone = error instanceof ApiClientError && error.status === 404;
  const problem = ask.isError ? PROBLEMS.unavailable
    : state === "unsourced" ? "Too little has been written about this to make a guide."
    : state === "off" ? "Guides need Claude, which an administrator can turn on in Settings."
    : state && PROBLEMS[state];
  // A finished guide is there to read while its films are found.
  const waiting = !films.data && !films.error && state !== "ok";
  const words = data?.story ? (
    <Story
      story={data.story}
      isBeingWritten={writing}
      hasHeader={!opensWithFilms}
      piece={writing || watched.current ? "animate-in fade-in duration-500 motion-reduce:animate-none" : undefined}
    />
  ) : null;
  const progress = writing ? (
    <p role="status" className="text-muted-foreground motion-safe:animate-pulse">{data?.story ? "Writing…" : "Reading about it…"}</p>
  ) : null;
  const canAsk = !writing && (state === "ready" || state === "unavailable");
  const button = canAsk ? (
    <Button onClick={() => ask.mutate()}>{problem && (asked || !opensWithFilms) ? "Try again" : "Write the guide"}</Button>
  ) : null;
  return (
    <div className={cn("mx-auto flex w-full flex-col gap-6", opensWithFilms ? "max-w-5xl" : "max-w-3xl")} aria-busy={writing}>
      <a href="#/guides" onClick={openAtTop} className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronLeftIcon className="size-4" aria-hidden="true" />
        Guides
      </a>
      {(isLoading && !writing) || waiting ? <Skeleton aria-busy="true" className="aspect-video w-full" /> : null}
      {error && !data ? (
        <div className="flex flex-col items-start gap-3">
          <p>{gone ? "There is no guide to that." : "The guide didn’t load."}</p>
          {gone ? null : <Button variant="outline" size="sm" onClick={() => void refetch()}>Try again</Button>}
        </div>
      ) : null}
      {opensWithFilms ? (
        <>
          <SubjectHeader films={page} />
          <SubjectFilms films={page} />
          {words ? <div className="mt-6 max-w-3xl">{words}</div> : null}
          {progress}
          {canAsk || (asked && problem) ? (
            <section aria-labelledby="write-heading" className="mt-4 flex flex-col items-start gap-4 rounded-xl border bg-card p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
              <div className="flex flex-col gap-1">
                <h2 id="write-heading" className="font-heading text-lg font-semibold tracking-tight">Want the story behind them?</h2>
                <p role="status" className="text-muted-foreground">{(asked && problem) || "Claude can write a guide in about two minutes."}</p>
              </div>
              {button}
            </section>
          ) : null}
        </>
      ) : waiting ? null : (
        <>
          {words ?? (data ? (
            <header className="flex flex-col gap-2">
              <p className="text-sm font-medium tracking-wide text-primary uppercase">Guide</p>
              <h1 className="font-heading text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-5xl">{data.title}</h1>
            </header>
          ) : null)}
          {progress}
          {!writing && data && state !== "ok" ? (
            <div className="flex flex-col items-start gap-3">
              <p role="status" className="text-muted-foreground">
                {problem ?? "Nobody has asked for this guide yet. Claude writes it from around the web, which takes about two minutes."}
              </p>
              {button}
            </div>
          ) : null}
          {page && state === "ok" ? <div className="mt-8 flex flex-col gap-6"><SubjectFilms films={page} /></div> : null}
        </>
      )}
      <KeepExploring subjects={films.data?.related ?? []} />
    </div>
  );
}
