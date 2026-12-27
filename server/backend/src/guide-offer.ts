import { findGuideTopic, type GuideTopic } from "./guide-topics.js";
import type { GuideService } from "./guides.js";
import type { GuideOffer } from "./schemas/guide-offer.js";
import type { StoredStory, StoryStore } from "./stories.js";
import { subjectImage, type Subjects } from "./subjects.js";
import { titleKey, titleWords } from "./title-match.js";

/**
 * What to offer somebody searching for a subject: the story Churn already has
 * about a director, the subject's guide or its films, or a guide Claude could
 * write. Asks nobody anything.
 */
export async function offerGuide(
  query: string,
  person: string | undefined,
  { stories, guides, subjects, claudeIsOn }: { stories: StoryStore; guides: GuideService; subjects: Subjects; claudeIsOn: boolean },
): Promise<GuideOffer | undefined> {
  const names = [query, ...(person ? [person] : [])].map((name) => titleKey(titleWords(name)));
  const own = (await stories.directors()).find(({ story }) => names.includes(titleKey(titleWords(story.title))));
  if (own) {
    const { title, subtitle } = own.story;
    return { state: "ok", id: own.id, title, ...(subtitle ? { subtitle } : {}), written: true };
  }
  const topic = findGuideTopic(query, person);
  return topic && offerOf(topic, await guidesNow(stories, guides, claudeIsOn), subjects);
}

interface GuidesNow {
  /** `off`: there could be one if Claude were on. */
  now(id: string): ReturnType<GuideService["now"]> | { state: "off"; story?: undefined };
}

/** The guides that come with churn, and then, with Claude on, the ones it wrote here. */
export async function guidesNow(stories: StoryStore, guides: GuideService, claudeIsOn: boolean): Promise<GuidesNow & { own: StoredStory[] }> {
  const own = await stories.guides();
  return {
    own,
    now(id) {
      const mine = own.find((guide) => guide.id === id);
      if (mine) return { state: "ok", story: mine.story };
      return claudeIsOn ? guides.now(id) : { state: "off" };
    },
  };
}

/** Nothing when a subject has neither films nor any way to have a guide. */
export function offerOf(topic: GuideTopic, guides: GuidesNow, subjects: Subjects): GuideOffer | undefined {
  const { state, story } = guides.now(topic.id);
  const subject = subjects.get(topic.id);
  if (!subject && (state === "unsourced" || state === "off")) return undefined;
  const subtitle = (state === "ok" ? story?.subtitle : undefined) ?? subject?.line;
  const imageUrl = subjectImage(subject);
  return {
    // Something that went wrong a moment ago can be tried again.
    state: state === "ok" || state === "writing" ? state : "ready",
    id: topic.id,
    title: topic.name,
    ...(subtitle ? { subtitle } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };
}
