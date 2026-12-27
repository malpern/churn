import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { Check } from "typebox/value";

import { StoryFile, type StoryBlock } from "./schemas/stories.js";
import { isAllowedArtworkUrl } from "./search.js";

export const STORY_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID_LENGTH = 80;

export interface StoredStory {
  id: string;
  story: StoryFile;
}

/**
 * Stories: long text with pictures, links and movies, one JSON file each. They
 * are part of churn, in `server/stories`, and change only with a release.
 */
export interface StoryStore {
  /** All but the directors' and the guides, newest first. */
  list(): Promise<StoredStory[]>;
  /** The directors', in the order of their page. */
  directors(): Promise<StoredStory[]>;
  /** The guides that come with churn, in the order to show them. */
  guides(): Promise<StoredStory[]>;
  get(id: string): Promise<StoryFile | null>;
}

export function isStoryId(id: string): boolean {
  return id.length <= MAX_ID_LENGTH && STORY_ID_PATTERN.test(id);
}

export function createStoryStore(options: { directory?: string; onWarning?: (message: string) => void }): StoryStore {
  const { directory, onWarning } = options;

  async function read(id: string): Promise<StoryFile | null> {
    if (!directory || !isStoryId(id)) return null;
    try {
      const story: unknown = JSON.parse(await readFile(path.join(directory, `${id}.json`), "utf8"));
      if (Check(StoryFile, story)) return story;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    }
    onWarning?.(`Could not read the story ${id}`);
    return null;
  }

  async function all(): Promise<StoredStory[]> {
    const names = directory ? await readdir(directory).catch(() => [] as string[]) : [];
    const ids = names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length));
    const stories = await Promise.all(ids.map(async (id) => ({ id, story: await read(id) })));
    return stories.filter((entry): entry is StoredStory => entry.story !== null);
  }

  return {
    async directors() {
      const order = ({ story }: StoredStory) => story.director?.order ?? 0;
      return (await all()).filter(({ story }) => story.director).sort((a, b) => order(a) - order(b));
    },
    async guides() {
      const order = ({ story }: StoredStory) => story.guide?.order ?? 0;
      return (await all()).filter(({ story }) => story.guide).sort((a, b) => order(a) - order(b));
    },
    async list() {
      return (await all())
        .filter(({ story }) => !story.director && !story.guide)
        // Newest first; the ones without a date last, by title.
        .sort((a, b) =>
          (b.story.source?.date ?? "").localeCompare(a.story.source?.date ?? "") ||
          a.story.title.localeCompare(b.story.title));
    },
    get: read,
  };
}

const MOVIE_LINK = /\]\(movie:(\d{1,9})\)/g;

/** The movies a story shows, and the ones its text links to, each in order. */
export function storyMovies(story: StoryFile): { shown: number[]; linked: number[] } {
  const shown = new Set<number>();
  const linked = new Set<number>();
  for (const block of story.blocks) {
    if (block.type === "titles") block.movies.forEach((id) => shown.add(id));
    if (block.type === "text") for (const [, id] of block.text.matchAll(MOVIE_LINK)) linked.add(Number(id));
  }
  return { shown: [...shown], linked: [...linked] };
}

/** TMDB's originals can be many megabytes; this is plenty for a page. */
export function storyImage(url: string | undefined): string | undefined {
  if (!url || !isAllowedArtworkUrl(url)) return undefined;
  const sized = url.replace(/^(https:\/\/image\.tmdb\.org\/t\/p\/)original\//, "$1w1280/");
  return `/api/search/images/radarr?url=${encodeURIComponent(sized)}`;
}

/** The films a subject is known by, with their posters. */
export function knownFilms(films: ReadonlyArray<{ title: string; poster: string }> = []): Array<{ title: string; imageUrl: string }> {
  return films.flatMap(({ title, poster }) => {
    const imageUrl = storyImage(poster);
    return imageUrl ? [{ title, imageUrl }] : [];
  });
}

/** A story's blocks for clients: pictures resolved, and movies churn couldn't find left out. */
export function storyBlocks(
  story: StoryFile,
  found: (tmdbId: number) => boolean,
  art: (tmdbId: number) => string | undefined,
): StoryBlock[] {
  return story.blocks.flatMap((block): StoryBlock[] => {
    switch (block.type) {
      case "heading":
        return [{ type: "heading", text: block.text }];
      case "text":
        return [{ type: "text", text: block.text }];
      case "image": {
        const imageUrl = storyImage(block.url ?? (block.movie === undefined ? undefined : art(block.movie)));
        if (!imageUrl) return [];
        return [{
          type: "image",
          imageUrl,
          ...(block.caption ? { caption: block.caption } : {}),
          ...(block.credit ? { credit: block.credit } : {}),
        }];
      }
      case "titles": {
        const titles = block.movies.filter(found).map((id) => `movie:${id}`);
        return titles.length > 0 ? [{ type: "titles", titles }] : [];
      }
    }
  });
}
