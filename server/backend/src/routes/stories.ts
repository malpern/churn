import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";

import { requireAuth } from "../auth.js";
import type { AppConfig } from "../config.js";
import { ApiError } from "../errors.js";
import { ErrorResponse, ref } from "../schemas/common.js";
import { DirectorsResponse, StoriesResponse, StoryResponse } from "../schemas/stories.js";
import { storyImage, type StoryStore } from "../stories.js";
import { describeStory, summarizeStories } from "../story-response.js";

const Params = Type.Object({ id: Type.String() });

export function registerStoryRoutes(app: FastifyInstance, config: AppConfig, store: StoryStore): void {
  const api = app.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ["Discovery"];

  api.get("/api/stories", {
    schema: {
      operationId: "listStories",
      tags,
      summary: "List the stories",
      response: { 200: ref(StoriesResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    return { stories: await summarizeStories(config, await store.list()) };
  });

  api.get("/api/directors", {
    schema: {
      operationId: "listDirectors",
      tags,
      summary: "List the directors with a story",
      response: { 200: ref(DirectorsResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    return {
      directors: (await store.directors()).map(({ id, story }) => {
        const imageUrl = storyImage(story.director?.portrait);
        const films = (story.director?.films ?? []).flatMap(({ title, poster }) => {
          const imageUrl = storyImage(poster);
          return imageUrl ? [{ title, imageUrl }] : [];
        });
        return {
          id,
          title: story.title,
          ...(story.subtitle ? { subtitle: story.subtitle } : {}),
          ...(imageUrl ? { imageUrl } : {}),
          ...(films.length ? { films } : {}),
        };
      }),
    };
  });

  api.get("/api/stories/:id", {
    schema: {
      operationId: "getStory",
      tags,
      summary: "Get a story with its movies",
      params: Params,
      response: { 200: ref(StoryResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const story = await store.get(request.params.id);
    if (!story) throw new ApiError(404, "story_not_found", "That story isn't here any more");
    return describeStory(config, request.params.id, story);
  });
}
