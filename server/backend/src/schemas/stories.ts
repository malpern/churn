import { Type, type Static } from "typebox";

import { model, ref, stringEnum } from "./common.js";
import { GuideOffer } from "./guide-offer.js";
import { SearchResult } from "./search.js";

const TmdbId = Type.Integer({ minimum: 1 });
const Line = Type.String({ minLength: 1, maxLength: 300 });

const Source = Type.Object({
  name: Line,
  url: Type.Optional(Type.String({ pattern: "^https://", maxLength: 2000 })),
  date: Type.Optional(Type.String({ format: "date" })),
});

/** An artwork address, or a movie whose own artwork to use. */
const Picture = {
  movie: Type.Optional(TmdbId),
  url: Type.Optional(Type.String({ maxLength: 2000 })),
  caption: Type.Optional(Type.String({ maxLength: 600 })),
  credit: Type.Optional(Type.String({ maxLength: 300 })),
};

/** The films most people would know a director by. */
const Films = Type.Array(Type.Object({ title: Line, poster: Type.String({ maxLength: 2000 }) }), { maxItems: 3 });

/**
 * A story as someone writes it: a JSON file in `server/stories`. Text may use
 * **bold**, *italic*, [links](https://example.com) and links to movies by TMDB
 * id, [like this](movie:33).
 */
export const StoryFile = Type.Object({
  title: Line,
  kicker: Type.Optional(Line),
  subtitle: Type.Optional(Type.String({ maxLength: 600 })),
  byline: Type.Optional(Line),
  source: Type.Optional(Source),
  hero: Type.Optional(Type.Object(Picture)),
  /**
   * A story about a director: their place on the Directors page, their
   * portrait, and the films most people would know them by.
   */
  director: Type.Optional(Type.Object({
    order: Type.Integer({ minimum: 1 }),
    /** Who they are on TMDB; two for a pair. Someone else may share the name. */
    people: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
    portrait: Type.String({ maxLength: 2000 }),
    films: Type.Optional(Films),
  })),
  /** A guide that is always there. The file is named for its subject in `guide-topics.ts`. */
  guide: Type.Optional(Type.Object({ order: Type.Integer({ minimum: 1 }) })),
  blocks: Type.Array(Type.Union([
    Type.Object({ type: Type.Literal("heading"), text: Line }),
    Type.Object({ type: Type.Literal("text"), text: Type.String({ minLength: 1, maxLength: 20_000 }) }),
    Type.Object({ type: Type.Literal("image"), ...Picture }),
    Type.Object({ type: Type.Literal("titles"), movies: Type.Array(TmdbId, { minItems: 1, maxItems: 40 }) }),
  ]), { minItems: 1, maxItems: 400 }),
});
export type StoryFile = Static<typeof StoryFile>;

const KnownFilms = Type.Optional(Type.Array(Type.Object({
  title: Type.String(),
  imageUrl: Type.String(),
}), { description: "Three at most, the ones people are likeliest to know." }));

export const StorySummary = model("StorySummary", Type.Object({
  id: Type.String(),
  title: Type.String(),
  kicker: Type.Optional(Type.String()),
  subtitle: Type.Optional(Type.String()),
  imageUrl: Type.Optional(Type.String()),
  films: KnownFilms,
}));
export type StorySummary = Static<typeof StorySummary>;

export const StoriesResponse = model("StoriesResponse", Type.Object({
  stories: Type.Array(ref(StorySummary)),
}));
export type StoriesResponse = Static<typeof StoriesResponse>;

/** Stories about directors; `title` is the name and `imageUrl` a portrait. */
export const DirectorSummary = model("DirectorSummary", Type.Object({
  id: Type.String(),
  title: Type.String(),
  subtitle: Type.Optional(Type.String()),
  imageUrl: Type.Optional(Type.String()),
  films: KnownFilms,
}));

export const DirectorsResponse = model("DirectorsResponse", Type.Object({
  directors: Type.Array(ref(DirectorSummary)),
}));
export type DirectorsResponse = Static<typeof DirectorsResponse>;

/** One part of a story. Which fields it has follows from `type`; skip a type you don't know. */
export const StoryBlock = model("StoryBlock", Type.Object({
  type: Type.String({ description: "`heading`, `text`, `image` or `titles`. More may be added." }),
  text: Type.Optional(Type.String({ description: "Markdown: bold, italic and links. `movie:<TMDB id>` links are result keys, and `story:<id>` ones are in `stories`." })),
  imageUrl: Type.Optional(Type.String()),
  caption: Type.Optional(Type.String()),
  credit: Type.Optional(Type.String()),
  titles: Type.Optional(Type.Array(Type.String(), { description: "Keys into the story's `titles`." })),
}));
export type StoryBlock = Static<typeof StoryBlock>;

export const StoryResponse = model("StoryResponse", Type.Object({
  id: Type.String(),
  title: Type.String(),
  kicker: Type.Optional(Type.String()),
  subtitle: Type.Optional(Type.String()),
  byline: Type.Optional(Type.String()),
  source: Type.Optional(Source),
  imageUrl: Type.Optional(Type.String()),
  imageCaption: Type.Optional(Type.String()),
  blocks: Type.Array(ref(StoryBlock)),
  titles: Type.Array(ref(SearchResult), { description: "Every movie the story shows or links to." }),
  director: Type.Optional(Type.Boolean({ description: "It is on the Directors page." })),
  mentioned: Type.Array(Type.String(), { description: "Keys of movies linked in the text but shown nowhere in it." }),
  stories: Type.Array(ref(StorySummary), { description: "The stories its text links to." }),
  watched: Type.Array(Type.String(), { description: "Keys of the movies the signed-in person has watched." }),
  libraryState: stringEnum(["ok", "unavailable"]),
}));
export type StoryResponse = Static<typeof StoryResponse>;

export const GuidesResponse = model("GuidesResponse", Type.Object({
  guides: Type.Array(ref(StorySummary), { description: "The finished ones: Churn's own, then the household's, newest first." }),
  ideas: Type.Array(ref(GuideOffer), { description: "A few subjects without a guide yet, others each day." }),
  groups: Type.Array(Type.Object({
    title: Type.String(),
    subjects: Type.Array(ref(GuideOffer)),
  }), { description: "Every subject but directors, to browse." }),
}));
export type GuidesResponse = Static<typeof GuidesResponse>;

export const MovieGuidesResponse = model("MovieGuidesResponse", Type.Object({
  guides: Type.Array(ref(StorySummary)),
  stories: Type.Array(ref(StorySummary), { description: "Directors' first. They open as stories, not guides." }),
}));
export type MovieGuidesResponse = Static<typeof MovieGuidesResponse>;

/** A guide to a director, a kind of film, a movement or a technique. */
export const GuideResponse = model("GuideResponse", Type.Object({
  /**
   * `ready`: nobody has asked for it, and asking is allowed. `writing`: ask again in a second.
   * `unsourced`: too little is written about the subject. `off`: Claude isn't switched on. `limit`:
   * this month's limit is spent.
   */
  state: stringEnum(["ok", "ready", "writing", "unsourced", "off", "limit", "refused", "unavailable"]),
  id: Type.String(),
  title: Type.String(),
  /** While `writing`, only the pieces finished so far, and none of its movies. */
  story: Type.Optional(ref(StoryResponse)),
}));
export type GuideResponse = Static<typeof GuideResponse>;

/** What there is to watch and where to go next, whether or not a subject has a guide. */
export const GuideFilmsResponse = model("GuideFilmsResponse", Type.Object({
  /**
   * The subject's films in rows, with its picture and a line about it. Once its
   * guide is finished, only the films the guide doesn't show, under one heading.
   */
  films: Type.Optional(ref(StoryResponse)),
  related: Type.Array(ref(GuideOffer), { description: "Subjects to go on to." }),
}));
export type GuideFilmsResponse = Static<typeof GuideFilmsResponse>;
