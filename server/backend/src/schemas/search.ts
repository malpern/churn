import { Type, type Static } from "typebox";

import { ArrServiceState, model, ref, RequestKind, stringEnum, Timestamp } from "./common.js";
import { GuideOffer } from "./guide-offer.js";

export const SearchResult = model(
  "SearchResult",
  Type.Object({
    key: Type.String(),
    kind: RequestKind,
    service: stringEnum(["sonarr", "radarr"]),
    title: Type.String(),
    year: Type.Optional(Type.Integer()),
    overview: Type.Optional(Type.String()),
    rating: Type.Optional(Type.Number()),
    votes: Type.Optional(
      Type.Integer({ description: "IMDb/TVDB vote count, used to rank results." }),
    ),
    certification: Type.Optional(Type.String()),
    runtimeMinutes: Type.Optional(Type.Number()),
    genres: Type.Optional(Type.Array(Type.String())),
    network: Type.Optional(Type.String()),
    tvdbId: Type.Optional(Type.Integer()),
    tmdbId: Type.Optional(Type.Integer()),
    imdbId: Type.Optional(Type.String()),
    imageUrl: Type.Optional(Type.String()),
    inLibrary: Type.Union([Type.Boolean(), Type.Null()]),
    radarrId: Type.Optional(Type.Integer({ description: "Owned movie id for Radarr links." })),
    available: Type.Optional(
      Type.Boolean({
        description: "True when the arr has the movie file or every series episode.",
      }),
    ),
    seasons: Type.Optional(
      Type.Array(Type.Object({ seasonNumber: Type.Integer(), monitored: Type.Boolean() })),
    ),
  }),
);
export type SearchResult = Static<typeof SearchResult>;

export const SearchServiceState = model(
  "SearchServiceState",
  Type.Object({
    id: stringEnum(["sonarr", "radarr"]),
    state: ArrServiceState,
    detail: Type.Optional(Type.String()),
    count: Type.Integer(),
  }),
);
export type SearchServiceState = Static<typeof SearchServiceState>;

export const SearchPerson = model(
  "SearchPerson",
  Type.Object({
    id: Type.String({ description: "The key of their page, `/person/{personId}`." }),
    name: Type.String(),
    imageUrl: Type.Optional(Type.String()),
  }),
);
export type SearchPerson = Static<typeof SearchPerson>;

export const SearchResponse = model(
  "SearchResponse",
  Type.Object(
    {
      query: Type.String(),
      searchedAt: Timestamp,
      results: Type.Array(ref(SearchResult)),
      services: Type.Array(ref(SearchServiceState)),
      people: Type.Optional(
        Type.Array(ref(SearchPerson), { description: "Actors, directors and writers of that name, best known first." }),
      ),
      peopleFirst: Type.Optional(
        Type.Boolean({ description: "The search is somebody's name rather than a title." }),
      ),
      didYouMean: Type.Optional(
        Type.String({ description: "Probably what was meant, when nothing fits what was typed." }),
      ),
      completions: Type.Optional(
        Type.Array(Type.String(), { description: "Well-known titles and names beginning with the query." }),
      ),
      guide: Type.Optional(ref(GuideOffer)),
    },
    { description: "Matching movies and series, best match first." },
  ),
);
export type SearchResponse = Static<typeof SearchResponse>;
