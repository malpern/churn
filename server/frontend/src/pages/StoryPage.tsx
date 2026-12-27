import { useQuery } from "@tanstack/react-query";
import { ChevronLeftIcon, TriangleAlertIcon } from "lucide-react";

import { ApiClientError, fetchStory } from "@/api/client";
import type { SearchResult, StoryResponse } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { openAtTop } from "@/features/person/CastStrip";
import { useTitleRequests } from "@/features/search/use-title-requests";
import { paragraphs } from "@/features/stories/story-text";
import { StoryText } from "@/features/stories/StoryText";
import { StoryTitleCard } from "@/features/stories/StoryTitleCard";
import { cn } from "@/lib/utils";

/** A long read: text, pictures and links, with its movies ready to open or get. */
export function StoryPage({ id }: { id: string }) {
  const query = useQuery({ queryKey: ["story", id], queryFn: () => fetchStory(id), staleTime: 10 * 60_000 });
  const gone = query.error instanceof ApiClientError && query.error.status === 404;
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <a
        href={query.data?.director ? "#/directors" : "#/search"}
        onClick={openAtTop}
        className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ChevronLeftIcon className="size-4" aria-hidden="true" />
        {query.data?.director ? "Directors" : "Find Something New"}
      </a>
      {query.isLoading ? <StorySkeleton /> : null}
      {query.error && !query.data ? (
        <Alert>
          <TriangleAlertIcon />
          <AlertTitle>{gone ? "This story isn’t here any more" : "The story didn’t load"}</AlertTitle>
          {gone ? null : (
            <AlertDescription>
              <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Try again</Button>
            </AlertDescription>
          )}
        </Alert>
      ) : null}
      {query.data ? <Story story={query.data} /> : null}
    </div>
  );
}

export function Story({ story, piece, isBeingWritten = false, hasHeader = true }: {
  story: StoryResponse;
  piece?: string;
  /** More is coming, its picture last, so the picture's place is kept. */
  isBeingWritten?: boolean;
  /** Not below something that has introduced it. */
  hasHeader?: boolean;
}) {
  const requests = useTitleRequests();
  const titles = new Map(story.titles.map((title) => [title.key, title]));
  const pick = (keys: string[] = []) =>
    keys.map((key) => titles.get(key)).filter((title): title is SearchResult => title !== undefined);
  const mentioned = pick(story.mentioned);
  const owned = isBeingWritten ? undefined : ownedLine(story);
  const anchored = new Set<string>();
  const card = (title: SearchResult) => {
    const anchor = !anchored.has(title.key);
    anchored.add(title.key);
    return <StoryTitleCard key={title.key} result={title} requests={requests} anchor={anchor} watched={story.watched.includes(title.key)} />;
  };
  const credit = [story.byline, story.source ? storyDate(story.source.date) : undefined].filter(Boolean).join(" · ");
  const credits = credit || story.source ? (
    <>
      {credit}
      {credit && story.source ? " · " : null}
      {story.source ? <SourceName source={story.source} /> : null}
    </>
  ) : null;

  return (
    <article className="flex flex-col gap-6">
      {hasHeader ? <header className="flex flex-col gap-4">
        {story.imageUrl ? (
          <figure className="flex flex-col gap-2">
            <MotionImage src={story.imageUrl} alt="" className="aspect-video w-full rounded-xl bg-muted object-cover" />
            {story.imageCaption ? <Caption>{story.imageCaption}</Caption> : null}
          </figure>
        ) : isBeingWritten ? <div className="aspect-video w-full rounded-xl bg-muted" aria-hidden="true" /> : null}
        {story.kicker ? (
          <p className="text-sm font-medium tracking-wide text-primary uppercase">{story.kicker}</p>
        ) : null}
        <h1 className="font-heading text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-5xl">{story.title}</h1>
        {story.subtitle ? <p className="text-lg text-muted-foreground text-pretty sm:text-xl">{story.subtitle}</p> : null}
        {owned ? <p className="text-sm font-medium">{owned}</p> : null}
        {credits ? <p className="border-b pb-4 text-sm text-muted-foreground">{credits}</p> : null}
      </header> : null}

      {named(story.blocks).flatMap(([index, block]) => {
        switch (block.type) {
          case "heading":
            return (
              <h2 key={index} className={cn("mt-8 font-heading text-2xl leading-tight font-semibold tracking-tight text-balance sm:text-3xl", piece)}>
                {block.text}
              </h2>
            );
          case "text":
            return paragraphs(block.text ?? "").map((paragraph, part) => (
              <p key={`${index}-${part}`} className={cn("text-base leading-relaxed whitespace-pre-line text-foreground/85 text-pretty sm:text-lg sm:leading-relaxed", piece)}>
                <StoryText text={paragraph} titles={titles} />
              </p>
            ));
          case "image":
            return block.imageUrl ? (
              <figure key={index} className="flex flex-col gap-2">
                <MotionImage src={block.imageUrl} alt={block.caption ?? ""} loading="lazy" className="aspect-video w-full rounded-xl bg-muted object-cover" />
                {block.caption || block.credit ? (
                  <Caption>{[block.caption, block.credit].filter(Boolean).join(" ")}</Caption>
                ) : null}
              </figure>
            ) : null;
          case "titles":
            return <div key={index} className={cn("flex flex-col gap-3", piece)}>{pick(block.titles).map(card)}</div>;
          default:
            // A kind of block this page doesn't know yet.
            return null;
        }
      })}

      {/* At the end, where it moves nothing somebody is reading. */}
      {!hasHeader && credits ? <p className="text-sm text-muted-foreground">{credits}</p> : null}

      {mentioned.length > 0 ? (
        <section aria-labelledby="story-mentioned" className="mt-8 flex flex-col gap-4">
          <h2 id="story-mentioned" className="font-heading text-2xl font-semibold tracking-tight">Also mentioned</h2>
          <div className="flex flex-col gap-3">{mentioned.map(card)}</div>
        </section>
      ) : null}
    </article>
  );
}

/** How many of the films it recommends are here to watch; nothing when none are, or nobody can say. */
export function ownedLine(story: StoryResponse): string | undefined {
  if (story.libraryState !== "ok") return undefined;
  const shown = new Set(story.blocks.flatMap((block) => (block.type === "titles" ? block.titles ?? [] : [])));
  const films = story.titles.filter((title) => shown.has(title.key));
  const here = films.filter((title) => title.available).length;
  if (here === 0 || films.length < 2) return undefined;
  return here === films.length ? `You have all ${here} films` : `You have ${here} of these ${films.length} films`;
}

/**
 * Each block with a name taken from its section, so that it keeps it, and
 * isn't drawn afresh, when films arrive between blocks already on the page.
 */
function named<Block extends { type: string; text?: string }>(blocks: Block[]): Array<[string, Block]> {
  let section = "";
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    if (block.type === "heading") section = block.text ?? "";
    const name = `${section}/${block.type}`;
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return [`${name}/${count}`, block];
  });
}

function SourceName({ source }: { source: NonNullable<StoryResponse["source"]> }) {
  if (!source.url) return source.name;
  return (
    <a href={source.url} target="_blank" rel="noreferrer" className="underline underline-offset-4 hover:text-foreground">
      {source.name}
    </a>
  );
}

function Caption({ children }: { children: React.ReactNode }) {
  return <figcaption className="text-sm text-muted-foreground">{children}</figcaption>;
}

function storyDate(date: string | undefined): string | undefined {
  // Noon, so the day is the same in every time zone.
  return date && new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
}

function StorySkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-4">
      <Skeleton className="aspect-video w-full" />
      <Skeleton className="h-10 w-3/4" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}
