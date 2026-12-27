import type { StoryFile } from "./schemas/stories.js";
import type { StoredStory } from "./stories.js";

/** Links and titles in italics or bold, which are left as they are. */
const LEFT_ALONE = /(\[[^\]]*\]\([^)]*\)|\*{1,2}[^*]+\*{1,2})/;

/**
 * A story with each director it names, who has a story too, linked the first
 * time (`story:<id>`), and the ones it links to in order.
 */
export function linkDirectors(id: string, story: StoryFile, directors: StoredStory[]): { story: StoryFile; linked: StoredStory[] } {
  const waiting = new Map(directors.filter((director) => director.id !== id).map((director) => [nameOf(director), director]));
  if (waiting.size === 0) return { story, linked: [] };
  const names = [...waiting.keys()].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const named = new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.join("|")})(?![\\p{L}\\p{N}])`, "gu");
  const linked: StoredStory[] = [];
  const link = (text: string) =>
    text.split(LEFT_ALONE).map((part, index) => (index % 2 ? part : part.replace(named, (name) => {
      const director = waiting.get(name);
      if (!director) return name;
      waiting.delete(name);
      linked.push(director);
      return `[${name}](story:${director.id})`;
    }))).join("");
  const blocks = story.blocks.map((block) => (block.type === "text" ? { ...block, text: link(block.text) } : block));
  return { story: { ...story, blocks }, linked };
}

/** As a sentence has it: "the Coen Brothers". */
function nameOf({ story }: StoredStory): string {
  return story.title.replace(/^The /, "");
}
