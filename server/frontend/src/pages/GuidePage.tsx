import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeftIcon } from "lucide-react";

import { ApiClientError, askForGuide, fetchGuide } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { PROBLEMS } from "@/features/movie/TitleNotes";
import { openAtTop } from "@/features/person/CastStrip";
import { takeAsk } from "@/features/stories/guide-asks";
import { Story } from "@/pages/StoryPage";

/** A guide Claude wrote when somebody asked, followed section by section while it is written. */
export function GuidePage({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const queryKey = ["guide", id];
  const { data, error, isLoading, refetch } = useQuery({
    queryKey,
    queryFn: () => fetchGuide(id),
    staleTime: (query) => (query.state.data?.state === "ok" ? 10 * 60_000 : 0),
    refetchInterval: (query) => (query.state.data?.state === "writing" ? 1000 : false),
  });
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

  const gone = error instanceof ApiClientError && error.status === 404;
  const problem = ask.isError ? PROBLEMS.unavailable
    : state === "unsourced" ? "Too little has been written about this to make a guide."
    : state === "off" ? "Guides need Claude, which an administrator can turn on in Settings."
    : state && PROBLEMS[state];
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6" aria-busy={writing}>
      <a href="#/search" onClick={openAtTop} className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronLeftIcon className="size-4" aria-hidden="true" />
        Find Something New
      </a>
      {isLoading && !writing ? <Skeleton aria-busy="true" className="aspect-video w-full" /> : null}
      {error && !data ? (
        <div className="flex flex-col items-start gap-3">
          <p>{gone ? "There is no guide to that." : "The guide didn’t load."}</p>
          {gone ? null : <Button variant="outline" size="sm" onClick={() => void refetch()}>Try again</Button>}
        </div>
      ) : null}
      {data?.story ? (
        <Story story={data.story} isBeingWritten={writing} piece={writing || watched.current ? "animate-in fade-in duration-500 motion-reduce:animate-none" : undefined} />
      ) : data ? (
        <header className="flex flex-col gap-2">
          <p className="text-sm font-medium tracking-wide text-primary uppercase">Guide</p>
          <h1 className="font-heading text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-5xl">{data.title}</h1>
        </header>
      ) : null}
      {writing ? (
        <p role="status" className="text-muted-foreground motion-safe:animate-pulse">
          {data?.story ? "Writing…" : "Reading about it…"}
        </p>
      ) : null}
      {!writing && data && state !== "ok" ? (
        <div className="flex flex-col items-start gap-3">
          <p role="status" className="text-muted-foreground">
            {problem ?? "Nobody has asked for this guide yet. Claude writes it from around the web, which takes about two minutes."}
          </p>
          {state === "ready" || state === "unavailable" ? (
            <Button onClick={() => ask.mutate()}>{state === "ready" && !ask.isError ? "Write the guide" : "Try again"}</Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
