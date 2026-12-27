import { useQuery } from "@tanstack/react-query";
import { BookOpenIcon } from "lucide-react";

import { fetchStories } from "@/api/client";
import type { StorySummary } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { openAtTop } from "@/features/person/CastStrip";
import { storyHash } from "@/hooks/use-hash-route";

/** Stories on Find Something New. */
export function StoryTiles() {
  const { data } = useQuery({ queryKey: ["stories"], queryFn: fetchStories, staleTime: 10 * 60_000 });
  const stories = data?.stories ?? [];
  if (stories.length === 0) return null;
  return (
    <section aria-labelledby="stories-heading" className="flex flex-col gap-4">
      <h2 id="stories-heading" className="font-heading text-xl font-semibold tracking-tight">Stories</h2>
      <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {stories.map((story) => (
          <li key={story.id}>
            <StoryCard story={story} href={storyHash(story.id)} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A guide to a subject has three films people know in place of one picture. */
export function StoryCard({ story, href }: { story: StorySummary; href: string }) {
  const { films = [] } = story;
  return (
    <a
      href={href}
      onClick={openAtTop}
      className="motion-poster-card flex h-full flex-col overflow-hidden rounded-xl border bg-card outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex aspect-video items-center justify-center gap-0.5 overflow-hidden bg-muted">
        {films.length > 0 ? films.map((film) => (
          <MotionImage key={film.title} src={film.imageUrl} alt="" loading="lazy" className="h-full min-w-0 flex-1 object-cover" />
        )) : story.imageUrl ? (
          <MotionImage src={story.imageUrl} alt="" loading="lazy" className="size-full object-cover" />
        ) : (
          <BookOpenIcon className="size-8 text-muted-foreground" aria-hidden="true" />
        )}
      </span>
      <span className="flex flex-col gap-1 p-4">
        {story.kicker && story.kicker !== "Guide" ? <span className="text-xs font-medium tracking-wide text-primary uppercase">{story.kicker}</span> : null}
        <span className="font-heading text-lg leading-snug font-semibold tracking-tight">{story.title}</span>
        {story.subtitle ? <span className="line-clamp-2 text-sm text-muted-foreground">{story.subtitle}</span> : null}
      </span>
    </a>
  );
}
