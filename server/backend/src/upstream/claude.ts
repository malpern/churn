import Anthropic from "@anthropic-ai/sdk";

export const CLAUDE_KEY_URL = "https://platform.claude.com/settings/keys";
const MODEL = "claude-opus-5-6";
/** Dollars per million tokens, which is also millionths of a dollar per token. */
const PRICE = { input: 4, output: 20 };
/** When Anthropic hands a request it declined to another model, at that model's price. */
const FALLBACK_PRICE = { input: 5, output: 25 };
/** Thinking counts towards this too. */
const MAX_TOKENS = 6000;
/** The most one request can cost: a full answer, and far more prompt than is ever sent. */
const worstCase = (promptTokens: number) => MAX_TOKENS * FALLBACK_PRICE.output + promptTokens * FALLBACK_PRICE.input;
export const SUGGEST_WORST_MICROS = worstCase(4000);
export const NOTES_WORST_MICROS = worstCase(12_000);
const TIMEOUT_MS = 90_000;

export class ClaudeError extends Error {
  constructor(
    readonly kind: "invalid_key" | "no_credit" | "unavailable",
    /** Whether the request may still be billed, for all churn knows. */
    readonly mayCost: boolean,
  ) {
    super(`Claude: ${kind}`);
  }
}

export interface FilmIdea {
  title: string;
  year: number;
  reason: string;
}

function client(apiKey: string, timeout: number): Anthropic {
  return new Anthropic({
    apiKey,
    // Only what was entered in Settings, never a login or address the server happens to have.
    authToken: null,
    baseURL: "https://api.anthropic.com",
    timeout,
    maxRetries: 0,
  });
}

function problem(error: unknown): ClaudeError {
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ClaudeError("invalid_key", false);
  }
  if (error instanceof Anthropic.APIConnectionError) return new ClaudeError("unavailable", true);
  if (error instanceof Anthropic.APIError) {
    return new ClaudeError(error.status === 402 ? "no_credit" : "unavailable", error.status === undefined);
  }
  return new ClaudeError("unavailable", true);
}

/** Check a key by looking the model up, which costs nothing. */
export async function checkClaudeKey(apiKey: string, timeoutMs: number): Promise<void> {
  try {
    await client(apiKey, timeoutMs).models.retrieve(MODEL);
  } catch (error) {
    throw problem(error);
  }
}

const SYSTEM = `You suggest films to someone who has just looked at one, the way a friend who knows film well would.

Suggest six other films. Choose the best ones, whether famous or not, each connected to this film in a different and specific way: what it borrowed from, what it influenced, the same idea handled differently, a filmmaker's earlier or later work. Leave out this film's sequels, prequels, remakes and anything else in its series.

For each, give the reason in one plain sentence of at most 25 words that names the actual connection. Don't give away the ending of either film. Only suggest films you are sure exist, with their original release year.`;

/** One question with an answer in a fixed shape. The answer is null when Claude didn't finish it. */
async function askForJson(
  apiKey: string,
  question: { system: string; content: object; schema: Record<string, unknown> },
  /** Given the finished pieces of the answer so far, as it is written. */
  onPart?: (part: unknown) => void,
): Promise<{ answer: unknown; micros: number }> {
  let response;
  try {
    // The client's own timeout covers only the wait for the first word.
    const stream = client(apiKey, TIMEOUT_MS).beta.messages.stream({
      model: MODEL,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      max_tokens: MAX_TOKENS,
      system: question.system,
      messages: [{ role: "user", content: JSON.stringify(question.content) }],
      output_config: { effort: "low", format: { type: "json_schema", schema: question.schema } },
    }, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (onPart) {
      stream.on("text", (delta, written) => {
        if (delta.includes("}")) onPart(finishedPart(written));
      });
    }
    response = await stream.finalMessage();
  } catch (error) {
    throw problem(error);
  }
  const handedOver = response.model !== MODEL || response.content.some((block) => block.type === "fallback");
  const price = handedOver ? FALLBACK_PRICE : PRICE;
  const micros = response.usage.input_tokens * price.input + response.usage.output_tokens * price.output;
  // Anything but a finished answer is billed, but may be cut short.
  const text = response.content.findLast((block) => block.type === "text");
  return { answer: response.stop_reason === "end_turn" && text ? parse(text.text) : null, micros };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The objects already complete in JSON still being written, without the one under way. */
export function finishedPart(text: string): unknown {
  const open: string[] = [];
  let inString = false;
  let end = 0;
  let closing = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (inString) {
      if (character === "\\") index += 1;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === "{") open.push("}");
    else if (character === "[") open.push("]");
    else if (character === "}" || character === "]") {
      open.pop();
      end = index + 1;
      closing = open.toReversed().join("");
    }
  }
  return parse(text.slice(0, end) + closing);
}

const list = (properties: Record<string, object>) => ({ type: "array", items: shape(properties) });
const shape = (properties: Record<string, object>) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const string = { type: "string" };

/** Films worth watching after this one, and why. Only its title and year are sent. */
export async function suggestFilms(
  apiKey: string,
  film: { title: string; year?: number },
): Promise<{ ideas: FilmIdea[]; micros: number }> {
  const { answer, micros } = await askForJson(apiKey, {
    system: SYSTEM,
    content: { title: film.title, year: film.year ?? null },
    schema: shape({ films: list({ title: string, year: { type: "integer" }, reason: string }) }),
  });
  return { ideas: readIdeas(answer), micros };
}

export const NOTES_SYSTEM = `You introduce a film to someone deciding whether to watch it, or about to. You are a friend who knows film well: warm, plain and specific, never a critic showing off and never an advertisement.

You are given the film's Wikipedia article, without its plot. Use only what the article says, not what you remember. Everything you write needs "evidence": 6 to 25 words copied exactly from the article, in one unbroken piece, that the statement rests on.

why: one or two sentences, at most 45 words, on why this film is worth an evening. Say what it is like to watch and what sets it apart. No praise that could describe any film, no awards, no box office.

notice: exactly three things to look or listen for while watching. Each has a heading of two to five words and one or two sentences, at most 35 words, saying what to notice and what it does. Prefer what can be seen or heard: how it is shot, cut, lit, designed, scored or performed.

films: other films the article itself says this one drew on ("from") or that drew on this one ("to"). At most three of each. The evidence must name the other film and say there was an influence. A comparison, a likeness, a shared actor or director, or a passing reference such as a character's name is not influence. Leave out sequels, prequels, remakes, adaptations of the same story and anything else in its series. "reason" is one sentence of at most 25 words saying what was taken. If the article names none, give an empty list; that is common.

The reader has not seen the film. Never reveal or hint at how it ends, who dies, who is guilty, a twist, a hidden identity, or that there is a twist at all, even if the article does.`;

export interface DraftNotes {
  why: { text: string; evidence: string } | null;
  notice: Array<{ heading: string; text: string; evidence: string }>;
  films: Array<FilmIdea & { direction: "from" | "to"; evidence: string }>;
}

export const NOTES_SCHEMA = shape({
  why: shape({ text: string, evidence: string }),
  notice: list({ heading: string, text: string, evidence: string }),
  films: list({ title: string, year: { type: "integer" }, direction: { type: "string", enum: ["from", "to"] }, reason: string, evidence: string }),
});

/** A short introduction to a film, from what its Wikipedia article says, whose text is all that is sent. */
export async function writeNotes(
  apiKey: string,
  article: { title: string; text: string },
  onPart: (draft: DraftNotes) => void,
): Promise<{ draft: DraftNotes; micros: number }> {
  const { answer, micros } = await askForJson(apiKey, {
    system: NOTES_SYSTEM, content: { title: article.title, article: article.text }, schema: NOTES_SCHEMA,
  }, (part) => onPart(readNotes(part)));
  return { draft: readNotes(answer), micros };
}

export function readNotes(answer: unknown): DraftNotes {
  const { why, notice, films } = (answer ?? {}) as { why?: Record<string, unknown>; notice?: unknown; films?: unknown };
  const text = (value: unknown, most: number) =>
    typeof value === "string" && value.trim() && value.length <= most ? value.trim() : null;
  const items = (value: unknown) => (Array.isArray(value) ? value : []).filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
  const introduction = text(why?.text, 600);
  const basis = text(why?.evidence, 600);
  return {
    why: introduction && basis ? { text: introduction, evidence: basis } : null,
    notice: items(notice).slice(0, 5).flatMap((item) => {
      const [heading, body, evidence] = [text(item.heading, 80), text(item.text, 500), text(item.evidence, 600)];
      return heading && body && evidence ? [{ heading, text: body, evidence }] : [];
    }),
    films: items(films).slice(0, 8).flatMap((item) => {
      const [title, reason, evidence] = [text(item.title, 200), text(item.reason, 300), text(item.evidence, 600)];
      return title && reason && evidence && Number.isInteger(item.year) && (item.direction === "from" || item.direction === "to")
        ? [{ title, year: item.year as number, reason, evidence, direction: item.direction }] : [];
    }),
  };
}

function readIdeas(answer: unknown): FilmIdea[] {
  const films = (answer as { films?: unknown } | null)?.films;
  return (Array.isArray(films) ? films : []).slice(0, 8).flatMap((film: Partial<FilmIdea> | null) =>
    typeof film?.title === "string" && film.title.trim() && Number.isInteger(film.year) &&
    typeof film.reason === "string" && film.reason.trim()
      ? [{ title: film.title.trim(), year: film.year!, reason: film.reason.trim().slice(0, 300) }]
      : []);
}
