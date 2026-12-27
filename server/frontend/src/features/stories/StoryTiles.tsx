import { useQuery } from "@tanstack/react-query";
import { BookOpenIcon } from "lucide-react";

import { fetchGuides, fetchStories } from "@/api/client";
import type { StorySummary } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { openAtTop } from "@/features/person/CastStrip";
import { guideHash, storyHash } from "@/hooks/use-hash-route";

/** Stories on Find Something New. */
export function StoryTiles() {
  const { data } = useQuery({ queryKey: ["stories"], queryFn: fetchStories, staleTime: 10 * 60_000 });
  return <Tiles id="stories" heading="Stories" stories={data?.stories} href={storyHash} />;
}

/** Guides somebody in the house asked for, newest first. An older server has none, and answers with an error. */
export function GuideTiles() {
  const { data } = useQuery({ queryKey: ["guides"], queryFn: fetchGuides, staleTime: 60_000 });
  return <Tiles id="guides" heading="Guides" stories={data?.guides} href={guideHash} />;
}

/** Nothing shows until there is one. */
function Tiles({ id, heading, stories = [], href }: {
  id: string; heading: string; stories?: StorySummary[]; href: (id: string) => string;
}) {
  if (stories.length === 0) return null;
  return (
    <section aria-labelledby={`${id}-heading`} className="flex flex-col gap-4">
      <h2 id={`${id}-heading`} className="font-heading text-xl font-semibold tracking-tight">{heading}</h2>
      <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {stories.map((story) => (
          <li key={story.id}>
            <a
              href={href(story.id)}
              onClick={openAtTop}
              className="motion-poster-card flex h-full flex-col overflow-hidden rounded-xl border bg-card outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex aspect-video items-center justify-center bg-muted">
                {story.imageUrl ? (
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
          </li>
        ))}
      </ul>
    </section>
  );
}
