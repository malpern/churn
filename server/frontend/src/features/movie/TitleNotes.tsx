import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";

import { askForTitleNotes, fetchTitleNotes } from "@/api/client";
import { cn } from "@/lib/utils";

export type Notes = Awaited<ReturnType<typeof fetchTitleNotes>>;

export const PROBLEMS: Partial<Record<Notes["state"], string>> = {
  limit: "This month’s limit for Claude is used up.",
  refused: "Claude no longer accepts Churn’s key. An administrator can fix it in Settings.",
  unavailable: "Claude couldn’t write this just now. Try again in a while.",
  unsourced: "Too little has been written about this film to introduce it.",
};

/** A film's notes, followed while they are written, and the way to ask for them. */
export function useTitleNotes(tmdbId: number | undefined) {
  const queryClient = useQueryClient();
  const queryKey = ["title-notes", tmdbId];
  const { data } = useQuery({
    queryKey,
    queryFn: () => fetchTitleNotes(tmdbId!),
    enabled: tmdbId !== undefined,
    staleTime: (query) => (query.state.data?.state === "ok" ? 60 * 60_000 : 0),
    refetchInterval: (query) => (query.state.data?.state === "writing" ? 1000 : false),
  });
  const ask = useMutation({
    mutationFn: () => askForTitleNotes(tmdbId!),
    onSuccess: async (answer) => {
      // An answer from before asking must not arrive after this one and undo it.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, answer);
    },
  });
  return { data, ask, writing: ask.isPending || data?.state === "writing" };
}

/**
 * A short introduction to a film: why watch it, what to notice, and what it
 * came from and led to. Written once, when someone first asks, and shown piece
 * by piece as it is. Hidden unless an administrator has switched Claude on.
 */
export function TitleNotes({ tmdbId }: { tmdbId: number }) {
  const { data, ask, writing } = useTitleNotes(tmdbId);
  // Pieces fade in only for someone who watched them being written.
  const watched = useRef(false);
  useEffect(() => {
    if (writing) watched.current = true;
  }, [writing]);
  if (!data || data.state === "off") return null;

  const heading = "font-heading text-xl font-semibold tracking-tight";
  const problem = ask.isError ? PROBLEMS.unavailable : PROBLEMS[data.state];
  if (!data.why && !writing) {
    return (
      <section aria-labelledby="notes-heading" className="flex flex-col gap-1">
        <h2 id="notes-heading" className={heading}>
          {data.state === "unsourced" ? "About this film" : (
            <button
              type="button"
              onClick={() => ask.mutate()}
              className="group -mx-2 flex min-h-11 items-center gap-2 rounded-md px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
            >
              About this film
              <ChevronRightIcon className="size-4 text-muted-foreground group-hover:text-foreground" aria-hidden="true" />
            </button>
          )}
        </h2>
        <p role="status" className="text-sm text-muted-foreground">{problem ?? "Why watch it, and what to notice"}</p>
      </section>
    );
  }

  const piece = watched.current || writing ? "animate-in fade-in duration-500" : undefined;
  return (
    <section aria-labelledby="notes-heading" aria-busy={writing} className="flex max-w-prose flex-col gap-4">
      <h2 id="notes-heading" className={heading}>About this film</h2>
      {data.why ? <p className={cn("text-base leading-relaxed", piece)}>{data.why}</p> : null}
      {data.notice.length > 0 ? (
        <Part title="What to notice" className={piece}>
          <dl className="flex flex-col gap-3">
            {data.notice.map(({ heading: name, text }) => (
              <div key={name} className={piece}>
                <dt className="font-medium">{name}</dt>
                <dd className="text-muted-foreground">{text}</dd>
              </div>
            ))}
          </dl>
        </Part>
      ) : null}
      {data.cameFrom.length > 0 ? <Films title="Came from" films={data.cameFrom} className={piece} /> : null}
      {data.ledTo.length > 0 ? <Films title="Led to" films={data.ledTo} className={piece} /> : null}
      {writing ? (
        <p role="status" className="text-sm text-muted-foreground motion-safe:animate-pulse">
          {data.why ? "Writing…" : "Reading about it…"}
        </p>
      ) : data.source ? (
        <p className="text-xs text-muted-foreground">
          Written by Claude from{" "}
          <a href={data.source.url} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
            {data.source.name}
          </a>
          . It can be wrong.
        </p>
      ) : null}
    </section>
  );
}

function Part({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <h3 className="text-sm font-semibold text-muted-foreground">{title}</h3>
      {children}
    </div>
  );
}

function Films({ title, films, className }: { title: string; films: Notes["cameFrom"]; className?: string }) {
  return (
    <Part title={title} className={className}>
      <ul className="flex flex-col gap-3">
        {films.map(({ reason, result }) => (
          <li key={result.key}>
            <p className="font-medium">
              {result.radarrId !== undefined ? (
                <a href={`#/library/movie/radarr/${result.radarrId}`} className="underline-offset-2 hover:underline">{result.title}</a>
              ) : result.title}
              {result.year ? <span className="font-normal text-muted-foreground"> {result.year}</span> : null}
            </p>
            <p className="text-muted-foreground">{reason}</p>
          </li>
        ))}
      </ul>
    </Part>
  );
}
