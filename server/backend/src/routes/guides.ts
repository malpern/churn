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
import { GuideResponse, GuidesResponse, MovieGuidesResponse } from "../schemas/stories.js";
import { storyMovies, type StoredStory, type StoryStore } from "../stories.js";
import { describeStory, summarizeStories } from "../story-response.js";
import { parseTmdbId } from "../tmdb-id.js";

const Params = Type.Object({ id: Type.String() });
const MovieParams = Type.Object({ tmdbId: Type.String() });

/** The guides that come with churn, and those Claude writes when someone asks and keeps for the whole household. */
export function registerGuideRoutes(
  app: FastifyInstance,
  config: AppConfig,
  { guides, connections, stories }: { guides: GuideService; connections: ConnectionStore; stories: StoryStore },
): void {
  const api = app.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ["Discovery"];
  const isOn = () => connections.claude()?.enabled === true;

  api.get("/api/guides", {
    schema: {
      operationId: "listGuides",
      tags,
      summary: "List the guides somebody asked for, and the subjects there could be one to",
      response: { 200: ref(GuidesResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const all = await guidesNow(stories, guides);
    const finished = await summarizeStories(config, finishedOf(all.own));
    if (!isOn()) return { guides: finished, ideas: [], groups: [] };
    const offers = (topics: GuideTopic[]) => topics.flatMap((topic) => offerOf(topic, all) ?? []);
    return {
      guides: finished,
      ideas: offers(guideIdeas(new Date(), ({ id }) => !["ok", "unsourced"].includes(all.now(id).state))),
      groups: guideGroups().map(({ title, topics }) => ({ title, subjects: offers(topics) })),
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
    const recommending = (from: StoredStory[]) => summarizeStories(config, from.filter(({ story }) => storyMovies(story).shown.includes(tmdbId)));
    const [found, told] = await Promise.all([recommending(finishedOf(own)), recommending([...directors, ...others])]);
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

  /** Churn's own, then the household's while Claude is on, without any it had written before churn had its own. */
  function finishedOf(own: StoredStory[]): StoredStory[] {
    const theirs = isOn() ? guides.list().map(({ topic, story }) => ({ id: topic.id, story })) : [];
    return [...own, ...theirs.filter(({ id }) => !own.some((guide) => guide.id === id))];
  }

  async function guideNow(auth: AuthContext, topic: GuideTopic): Promise<GuideResponse> {
    const about = { id: topic.id, title: topic.name };
    const all = await guidesNow(stories, guides);
    if (!isOn() && !all.own.some(({ id }) => id === topic.id)) return { state: "off", ...about };
    const { state, story } = all.now(topic.id);
    return { state, ...about, ...(story ? { story: await describeStory(config, auth, topic.id, story, await stories.directors()) } : {}) };
  }
}

function topicOf(id: string): GuideTopic {
  const topic = guideTopic(id);
  if (!topic) throw new ApiError(404, "guide_not_found", "There is no guide to that");
  return topic;
}
