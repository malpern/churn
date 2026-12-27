import { useState } from "react";
import { ChevronLeftIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { openAtTop } from "@/features/person/CastStrip";
import { SubjectCard, useGuides } from "@/features/stories/Guides";

/** Where somebody was browsing, for coming back from a guide. */
let lastGroup: string | undefined;

/** One finished guide, and every subject to explore. */
export function GuidesPage() {
  const query = useGuides();
  const [chosen, setChosen] = useState(lastGroup);
  const { guides = [], groups = [] } = query.data ?? {};
  const group = groups.find(({ title }) => title === chosen) ?? groups[0];
  // Another finished one each day.
  const featured = guides[Math.floor(Date.now() / 86_400_000) % guides.length];
  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
        <a href="#/search" onClick={openAtTop} className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeftIcon className="size-4" aria-hidden="true" />
          Find Something New
        </a>
        <h1 className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl">Guides</h1>
      </header>
      {query.isLoading ? <Skeleton className="h-96 w-full rounded-xl" /> : null}
      {query.error && !query.data ? (
        <div role="alert" className="flex flex-col items-start gap-3">
          <p>The guides didn’t load.</p>
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Try again</Button>
        </div>
      ) : null}
      {query.data && !group && guides.length === 0 ? <p className="text-muted-foreground">There are no guides here yet.</p> : null}
      {featured ? <section aria-label="Today’s guide"><SubjectCard subject={featured} isLarge /></section> : null}
      {group ? (
        <section aria-labelledby="subjects-heading" className="flex flex-col gap-4">
          <h2 id="subjects-heading" className="sr-only">Every Subject</h2>
          <div className="overflow-x-auto [scrollbar-width:none]">
            <ToggleGroup
              type="single"
              variant="outline"
              value={group.title}
              onValueChange={(title) => {
                if (!title) return;
                lastGroup = title;
                setChosen(title);
              }}
              aria-label="Kind of subject"
            >
              {groups.map(({ title }) => <ToggleGroupItem key={title} value={title}>{title}</ToggleGroupItem>)}
            </ToggleGroup>
          </div>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
            {group.subjects.map((subject) => <li key={subject.id}><SubjectCard subject={subject} /></li>)}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
