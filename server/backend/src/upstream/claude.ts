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
export const WORST_CASE_MICROS = MAX_TOKENS * FALLBACK_PRICE.output + 4000 * FALLBACK_PRICE.input;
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

/** Films worth watching after this one, and why. Only its title and year are sent. */
export async function suggestFilms(
  apiKey: string,
  film: { title: string; year?: number },
): Promise<{ ideas: FilmIdea[]; micros: number }> {
  let response;
  try {
    response = await client(apiKey, TIMEOUT_MS).beta.messages.create({
      model: MODEL,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      max_tokens: MAX_TOKENS,
      system: SYSTEM,
      messages: [{ role: "user", content: JSON.stringify({ title: film.title, year: film.year ?? null }) }],
      output_config: {
        effort: "low",
        format: { type: "json_schema", schema: {
          type: "object",
          properties: {
            films: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  year: { type: "integer" },
                  reason: { type: "string" },
                },
                required: ["title", "year", "reason"],
                additionalProperties: false,
              },
            },
          },
          required: ["films"],
          additionalProperties: false,
        } },
      },
    });
  } catch (error) {
    throw problem(error);
  }
  const price = response.model === MODEL ? PRICE : FALLBACK_PRICE;
  const micros = response.usage.input_tokens * price.input + response.usage.output_tokens * price.output;
  // Anything but a finished answer is billed, but may be cut short.
  const text = response.content.findLast((block) => block.type === "text");
  return { ideas: response.stop_reason === "end_turn" && text ? readIdeas(text.text) : [], micros };
}

function readIdeas(text: string): FilmIdea[] {
  let films: unknown;
  try {
    films = (JSON.parse(text) as { films?: unknown }).films;
  } catch {
    return [];
  }
  return (Array.isArray(films) ? films : []).slice(0, 8).flatMap((film: Partial<FilmIdea> | null) =>
    typeof film?.title === "string" && film.title.trim() && Number.isInteger(film.year) &&
    typeof film.reason === "string" && film.reason.trim()
      ? [{ title: film.title.trim(), year: film.year!, reason: film.reason.trim().slice(0, 300) }]
      : []);
}
