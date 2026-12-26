import { useQuery } from "@tanstack/react-query";

import { fetchPerson } from "@/api/client";
import type { PersonCredit } from "@/api/types";
import { CastCard } from "@/features/person/CastStrip";
import { PersonFilms } from "@/pages/PersonPage";

/**
 * People a search found. When the search was somebody's name, the first one's
 * films follow, the household's own at the front.
 */
export function PeopleResults({ people, showFilms }: { people: PersonCredit[]; showFilms: boolean }) {
  const first = people[0];
  return (
    <div className="flex flex-col gap-10">
      <section aria-labelledby="people-heading" className="flex flex-col gap-4">
        <h2 id="people-heading" className="font-heading text-xl font-semibold tracking-tight">
          People
        </h2>
        <ul className="-mx-1 flex snap-x gap-4 overflow-x-auto px-1 pt-1 pb-2 [scrollbar-width:thin]" data-dpad-row="">
          {people.map((person) => (
            <li key={person.id} className="w-24 shrink-0 snap-start sm:w-28">
              <CastCard person={person} />
            </li>
          ))}
        </ul>
      </section>
      {showFilms && first ? <Films key={first.id} id={first.id} /> : null}
    </div>
  );
}

function Films({ id }: { id: string }) {
  const { data } = useQuery({
    queryKey: ["person", id],
    queryFn: () => fetchPerson(id),
    staleTime: 10 * 60_000,
    retry: false,
  });
  return data ? <PersonFilms data={data} /> : null;
}
