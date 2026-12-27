import { findGuideTopic, type GuideTopic } from "./guide-topics.js";
import type { GuideService } from "./guides.js";
import type { GuideOffer } from "./schemas/guide-offer.js";
import type { StoryStore } from "./stories.js";
import { titleKey, titleWords } from "./title-match.js";

/**
 * The guide to offer somebody searching: the story Churn already has about a
 * director, one the household had written, or one Claude could write. Asks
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
  const topic = claudeIsOn ? findGuideTopic(query, person) : undefined;
  return topic && offerOf(topic, guides);
}

/** Nothing when too little has been written about it for a guide. */
export function offerOf(topic: GuideTopic, guides: GuideService): GuideOffer | undefined {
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
