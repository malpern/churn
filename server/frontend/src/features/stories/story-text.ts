/** A piece of a story's text: plain, or bold, italic or a link around more pieces. */
export type StoryInline =
  | { type: "text"; text: string }
  | { type: "strong"; children: StoryInline[] }
  | { type: "em"; children: StoryInline[] }
  | { type: "link"; href: string; children: StoryInline[] };

const INLINE = /\*\*(.+?)\*\*|\*([^*\s](?:[^*]*[^*\s])?)\*|\[([^\]]+)\]\(((?:https:\/\/|movie:)[^\s)]+)\)/s;

/**
 * The little markdown stories use: bold, italic and links, to the web or to a
 * movie (`movie:<TMDB id>`). Anything else stays as it was typed.
 */
export function parseInline(text: string): StoryInline[] {
  const match = INLINE.exec(text);
  if (!match) return text ? [{ type: "text", text }] : [];
  const [whole, strong, em, label, href] = match;
  const before = text.slice(0, match.index);
  const found: StoryInline =
    strong !== undefined
      ? { type: "strong", children: parseInline(strong) }
      : em !== undefined
        ? { type: "em", children: parseInline(em) }
        : { type: "link", href: href!, children: parseInline(label!) };
  return [
    ...(before ? [{ type: "text" as const, text: before }] : []),
    found,
    ...parseInline(text.slice(match.index + whole.length)),
  ];
}

export function paragraphs(text: string): string[] {
  return text.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
}

/** A story's id from the name of the file it came in. */
export function storyIdFor(fileName: string): string {
  return fileName
    .replace(/\.json$/i, "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 80)
    .replace(/^-+|-+$/g, "");
}
