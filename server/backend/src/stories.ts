import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { Check } from "typebox/value";

import { StoryFile, type StoryBlock } from "./schemas/stories.js";
import { isAllowedArtworkUrl } from "./search.js";

export const STORY_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID_LENGTH = 80;

export interface StoredStory {
  id: string;
  story: StoryFile;
  /** It ships with churn, so Settings can't remove it. */
  builtIn: boolean;
}

/**
 * Stories: long text with pictures, links and movies, one JSON file each. Some
 * ship with churn; an administrator's own are kept in the state directory, and
 * one with the same id replaces the one that ships until it is removed.
 */
export interface StoryStore {
  list(): Promise<StoredStory[]>;
  get(id: string): Promise<StoryFile | null>;
  save(id: string, story: StoryFile): Promise<void>;
  remove(id: string): Promise<void>;
}

export function isStoryId(id: string): boolean {
  return id.length <= MAX_ID_LENGTH && STORY_ID_PATTERN.test(id);
}

export function createStoryStore(options: {
  stateDir: string;
  builtInDir?: string;
  onWarning?: (message: string) => void;
}): StoryStore {
  const directory = path.join(options.stateDir, "stories");
  const fileFor = (id: string) => path.join(directory, `${id}.json`);

  async function readFrom(folder: string, id: string): Promise<StoryFile | null> {
    try {
      const story: unknown = JSON.parse(await readFile(path.join(folder, `${id}.json`), "utf8"));
      if (Check(StoryFile, story)) return story;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    }
    options.onWarning?.(`Could not read the story ${id}`);
    return null;
  }

  async function read(id: string): Promise<StoredStory | null> {
    if (!isStoryId(id)) return null;
    const own = await readFrom(directory, id);
    if (own) return { id, story: own, builtIn: false };
    const shipped = options.builtInDir ? await readFrom(options.builtInDir, id) : null;
    return shipped && { id, story: shipped, builtIn: true };
  }

  return {
    async list() {
      const folders = [directory, ...(options.builtInDir ? [options.builtInDir] : [])];
      const names = await Promise.all(folders.map((folder) => readdir(folder).catch(() => [] as string[])));
      const ids = new Set(names.flat().filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)));
      const stories = await Promise.all([...ids].map(read));
      return stories
        .filter((entry) => entry !== null)
        // Newest first; the ones without a date last, by title.
        .sort((a, b) =>
          (b.story.source?.date ?? "").localeCompare(a.story.source?.date ?? "") ||
          a.story.title.localeCompare(b.story.title));
    },
    get: async (id) => (await read(id))?.story ?? null,
    async save(id, story) {
      await mkdir(directory, { recursive: true });
      const temporary = `${fileFor(id)}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(story), { encoding: "utf8", mode: 0o600 });
      await rename(temporary, fileFor(id));
    },
    async remove(id) {
      await rm(fileFor(id), { force: true });
    },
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

/** What is wrong with a story beyond its shape, in words for whoever wrote it. */
export function storyProblem(story: StoryFile): string | null {
  const pictures = [story.hero, ...story.blocks.filter((block) => block.type === "image")];
  for (const picture of pictures) {
    if (!picture) continue;
    if (picture.url === undefined && picture.movie === undefined) return "Every image needs a movie or a url";
    if (picture.url !== undefined && !isAllowedArtworkUrl(picture.url)) {
      return "Images can only come from TMDB, TheTVDB or fanart.tv";
    }
  }
  return null;
}

/** TMDB's originals can be many megabytes; this is plenty for a page. */
export function storyImage(url: string | undefined): string | undefined {
  if (!url || !isAllowedArtworkUrl(url)) return undefined;
  const sized = url.replace(/^(https:\/\/image\.tmdb\.org\/t\/p\/)original\//, "$1w1280/");
  return `/api/search/images/radarr?url=${encodeURIComponent(sized)}`;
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
