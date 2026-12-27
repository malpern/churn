import type { SearchResult, StoryResponse } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { PosterShelf } from "@/features/search/PosterShelf";
import { ownedLine } from "@/pages/StoryPage";

/** What a subject opens to: its picture, a line about it, and its films. */
export function SubjectHeader({ films }: { films: StoryResponse }) {
  const owned = ownedLine(films);
  return (
    <header className="flex flex-col gap-3">
      <MotionImage src={films.imageUrl!} alt="" className="mb-2 aspect-video w-full rounded-xl bg-muted object-cover sm:aspect-21/9" />
      <h1 className="font-heading text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-5xl">{films.title}</h1>
      {films.subtitle ? <p className="text-lg text-muted-foreground text-pretty sm:text-xl">{films.subtitle}</p> : null}
      {owned ? <p className="text-sm font-medium">{owned}</p> : null}
    </header>
  );
}

/** Rows of posters, each under its heading. */
export function SubjectFilms({ films }: { films: StoryResponse }) {
  const titles = new Map(films.titles.map((title) => [title.key, title]));
  let heading = films.title;
  return films.blocks.map((block, index) => {
    if (block.type === "heading") heading = block.text ?? heading;
    if (block.type !== "titles") return null;
    const id = `films-${index}`;
    return (
      <section key={id} aria-labelledby={id} className="flex min-w-0 flex-col gap-4">
        <h2 id={id} className="font-heading text-xl font-semibold tracking-tight sm:text-2xl">{heading}</h2>
        <PosterShelf
          label={heading}
          items={(block.titles ?? []).map((key) => titles.get(key)).filter((title): title is SearchResult => title !== undefined)}
          watched={films.watched}
        />
      </section>
    );
  });
}
