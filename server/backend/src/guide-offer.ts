import { findGuideTopic, type GuideTopic } from "./guide-topics.js";
import type { GuideService } from "./guides.js";
import type { GuideOffer } from "./schemas/guide-offer.js";
import type { StoredStory, StoryStore } from "./stories.js";
import { titleKey, titleWords } from "./title-match.js";

/**
 * The guide to offer somebody searching: the story Churn already has about a
 * director or a subject, one the household had written, or one Claude could write. Asks
 * nobody anything.
 */
export async function offerGuide(
  query: string,
  person: string | undefined,
  { stories, guides, claudeIsOn }: { stories: StoryStore; guides: GuideService; claudeIsOn: boolean },
): Promise<GuideOffer | undefined> {
  const names = [query, ...(person ? [person] : [])].map((name) => titleKey(titleWords(name)));
  const own = (await stories.directors()).find(({ story }) => names.includes(titleKey(titleWords(story.title))));
  if (own) {
    const { title, subtitle } = own.story;
    return { state: "ok", id: own.id, title, ...(subtitle ? { subtitle } : {}), written: true };
  }
  const topic = findGuideTopic(query, person);
  if (!topic) return undefined;
  const all = await guidesNow(stories, guides);
  return claudeIsOn || all.own.some(({ id }) => id === topic.id) ? offerOf(topic, all) : undefined;
}

type GuidesNow = Pick<GuideService, "now">;

/** The guides that come with churn, and then the ones Claude wrote here. */
export async function guidesNow(stories: StoryStore, guides: GuideService): Promise<GuidesNow & { own: StoredStory[] }> {
  const own = await stories.guides();
  return {
    own,
    now(id) {
      const mine = own.find((guide) => guide.id === id);
      return mine ? { state: "ok", story: mine.story } : guides.now(id);
    },
  };
}

/** Nothing when too little has been written about it for a guide. */
export function offerOf(topic: GuideTopic, guides: GuidesNow): GuideOffer | undefined {
  const { state, story } = guides.now(topic.id);
  if (state === "unsourced") return undefined;
  return {
    // Something that went wrong a moment ago can be tried again.
    state: state === "ok" || state === "writing" ? state : "ready",
    id: topic.id,
    title: topic.name,
    ...(state === "ok" && story?.subtitle ? { subtitle: story.subtitle } : {}),
  };
}
