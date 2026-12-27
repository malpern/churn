import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";

import { requireAuth, type AuthContext } from "../auth.js";
import type { AppConfig } from "../config.js";
import type { ConnectionStore } from "../connections.js";
import { ApiError } from "../errors.js";
import { findFilm } from "../find-film.js";
import { guideGroups, guideIdeas, guideTopic, type GuideTopic } from "../guide-topics.js";
import { guidesNow, offerOf } from "../guide-offer.js";
import type { GuideService } from "../guides.js";
import { ErrorResponse, ref } from "../schemas/common.js";
import { GuideFilmsResponse, GuideResponse, GuidesResponse, MovieGuidesResponse } from "../schemas/stories.js";
import { storyMovies, type StoredStory, type StoryStore } from "../stories.js";
import { describeStory, summarizeStories } from "../story-response.js";
import { filmsPage, subjectImage, type Subjects } from "../subjects.js";
import { parseTmdbId } from "../tmdb-id.js";

const Params = Type.Object({ id: Type.String() });
const MovieParams = Type.Object({ tmdbId: Type.String() });

/**
 * Subjects to explore: the films churn has for each, the guides that come with
 * churn, and those Claude writes when someone asks and keeps for the household.
 */
export function registerGuideRoutes(
  app: FastifyInstance,
  config: AppConfig,
  { guides, connections, stories, subjects }: {
    guides: GuideService; connections: ConnectionStore; stories: StoryStore; subjects: () => Promise<Subjects>;
  },
): void {
  const api = app.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ["Discovery"];
  const isOn = () => connections.claude()?.enabled === true;

  api.get("/api/guides", {
    schema: {
      operationId: "listGuides",
      tags,
      summary: "List the finished guides, and every subject to browse",
      response: { 200: ref(GuidesResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const [all, films] = await Promise.all([guidesNow(stories, guides, isOn()), subjects()]);
    const offers = (topics: GuideTopic[]) => topics.flatMap((topic) => offerOf(topic, all, films) ?? []);
    return {
      guides: await summarizeGuides(finishedOf(all.own)),
      ideas: offers(ideasNow(all, films)),
      groups: guideGroups().map(({ title, topics }) => ({ title, subjects: offers(topics) })).filter((group) => group.subjects.length > 0),
    };
  });

  api.get("/api/guides/movie/:tmdbId", {
    schema: {
      operationId: "listMovieGuides",
      tags,
      summary: "List the finished guides and the stories that recommend a movie",
      params: MovieParams,
      response: { 200: ref(MovieGuidesResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const tmdbId = parseTmdbId(request.params.tmdbId);
    const [own, directors, others] = await Promise.all([stories.guides(), stories.directors(), stories.list()]);
    const recommending = (from: StoredStory[]) => from.filter(({ story }) => storyMovies(story).shown.includes(tmdbId));
    const [found, told] = await Promise.all([
      summarizeGuides(recommending(finishedOf(own))),
      summarizeStories(config, recommending([...directors, ...others])),
    ]);
    return { guides: found, stories: told };
  });

  api.get("/api/guides/:id", {
    schema: {
      operationId: "getGuide",
      tags,
      summary: "Get a guide, or how far writing it has got",
      params: Params,
      response: { 200: ref(GuideResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    const auth = requireAuth(request);
    reply.header("cache-control", "private, no-store");
    return guideNow(auth, topicOf(request.params.id));
  });

  api.get("/api/guides/:id/films", {
    schema: {
      operationId: "getGuideFilms",
      tags,
      summary: "Get a subject's films, and subjects to go on to",
      description: "Apart from the guide, which is asked for every second while it is written.",
      params: Params,
      response: { 200: ref(GuideFilmsResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    const auth = requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const topic = topicOf(request.params.id);
    const [all, films] = await Promise.all([guidesNow(stories, guides, isOn()), subjects()]);
    const subject = films.get(topic.id);
    const { state, story } = all.now(topic.id);
    const page = subject && filmsPage(topic.id, subject, state === "ok" ? story : undefined);
    const next = subject ? subject.related.flatMap((id) => guideTopic(id) ?? []) : ideasNow(all, films);
    return {
      ...(page ? { films: await describeStory(config, auth, topic.id, page, []) } : {}),
      related: next.flatMap((topic) => offerOf(topic, all, films) ?? []),
    };
  });

  api.post("/api/guides/:id", {
    schema: {
      operationId: "askForGuide",
      tags,
      summary: "Have a guide written",
      description: "Answers at once; the guide appears in GET as it is written, for whoever is looking. It costs the household a little, once.",
      params: Params,
      response: { 200: ref(GuideResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    const auth = requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const topic = topicOf(request.params.id);
    const written = (await stories.guides()).some(({ id }) => id === topic.id);
    if (isOn() && !written) guides.start(topic, (film) => findFilm(config, film));
    return guideNow(auth, topic);
  });

  /** A few subjects that have no guide, and can be opened. */
  function ideasNow(all: Awaited<ReturnType<typeof guidesNow>>, films: Subjects): GuideTopic[] {
    return guideIdeas(new Date(), (topic) => all.now(topic.id).state !== "ok" && offerOf(topic, all, films) !== undefined);
  }

  /** With the subject's own picture, the same wherever it appears. */
  async function summarizeGuides(finished: StoredStory[]) {
    const [summaries, films] = await Promise.all([summarizeStories(config, finished), subjects()]);
    return summaries.map((summary) => {
      const imageUrl = subjectImage(films.get(summary.id));
      return imageUrl ? { ...summary, imageUrl } : summary;
    });
  }

  /** Churn's own, then the household's while Claude is on, without any it had written before churn had its own. */
  function finishedOf(own: StoredStory[]): StoredStory[] {
    const theirs = isOn() ? guides.list().map(({ topic, story }) => ({ id: topic.id, story })) : [];
    return [...own, ...theirs.filter(({ id }) => !own.some((guide) => guide.id === id))];
  }

  async function guideNow(auth: AuthContext, topic: GuideTopic): Promise<GuideResponse> {
    const about = { id: topic.id, title: topic.name };
    const all = await guidesNow(stories, guides, isOn());
    const { state, story } = all.now(topic.id);
    return { state, ...about, ...(story ? { story: await describeStory(config, auth, topic.id, story, await stories.directors()) } : {}) };
  }
}

function topicOf(id: string): GuideTopic {
  const topic = guideTopic(id);
  if (!topic) throw new ApiError(404, "guide_not_found", "There is no guide to that");
  return topic;
}
