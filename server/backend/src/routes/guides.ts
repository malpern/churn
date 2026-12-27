import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";

import { requireAuth } from "../auth.js";
import type { AppConfig } from "../config.js";
import type { ConnectionStore } from "../connections.js";
import { ApiError } from "../errors.js";
import { findFilm } from "../find-film.js";
import { guideGroups, guideIdeas, guideTopic, type GuideTopic } from "../guide-topics.js";
import { offerOf } from "../guide-offer.js";
import type { GuideService } from "../guides.js";
import { ErrorResponse, ref } from "../schemas/common.js";
import { GuideResponse, GuidesResponse } from "../schemas/stories.js";
import { describeStory, summarizeStories } from "../story-response.js";

const Params = Type.Object({ id: Type.String() });

/** Guides Claude writes when someone asks, and keeps for the whole household. */
export function registerGuideRoutes(
  app: FastifyInstance,
  config: AppConfig,
  { guides, connections }: { guides: GuideService; connections: ConnectionStore },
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
    if (!isOn()) return { guides: [], ideas: [], groups: [] };
    const offers = (topics: GuideTopic[]) => topics.flatMap((topic) => offerOf(topic, guides) ?? []);
    return {
      guides: await summarizeStories(config, guides.list().map(({ topic, story }) => ({ id: topic.id, story }))),
      ideas: offers(guideIdeas(new Date(), ({ id }) => !["ok", "unsourced"].includes(guides.now(id).state))),
      groups: guideGroups().map(({ title, topics }) => ({ title, subjects: offers(topics) })),
    };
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
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    return guideNow(topicOf(request.params.id));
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
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const topic = topicOf(request.params.id);
    if (isOn()) guides.start(topic, (film) => findFilm(config, film));
    return guideNow(topic);
  });

  async function guideNow(topic: GuideTopic): Promise<GuideResponse> {
    const about = { id: topic.id, title: topic.name };
    if (!isOn()) return { state: "off", ...about };
    const { state, story } = guides.now(topic.id);
    return { state, ...about, ...(story ? { story: await describeStory(config, topic.id, story) } : {}) };
  }
}

function topicOf(id: string): GuideTopic {
  const topic = guideTopic(id);
  if (!topic) throw new ApiError(404, "guide_not_found", "There is no guide to that");
  return topic;
}
