import { BookOpenIcon, ChevronRightIcon } from "lucide-react";

import type { GuideOffer } from "@/api/types";
import { openAtTop } from "@/features/person/CastStrip";
import { askWhenOpened } from "@/features/stories/guide-asks";
import { guideHash, storyHash } from "@/hooks/use-hash-route";

/** Under the results of a search for a subject: the guide to it, or the way to have one written. */
export function GuideOfferCard({ offer }: { offer: GuideOffer }) {
  const unwritten = offer.state === "ready";
  return (
    <a
      href={offer.written ? storyHash(offer.id) : guideHash(offer.id)}
      onClick={() => {
        if (unwritten) askWhenOpened(offer.id);
        openAtTop();
      }}
      className="group flex w-full max-w-xl items-center gap-4 rounded-xl border bg-card p-4 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
    >
      <BookOpenIcon className="size-6 shrink-0 text-primary" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">{unwritten ? `Write a guide to ${offer.title}` : `A guide to ${offer.title}`}</span>
        <span className="text-sm text-muted-foreground">
          {offer.state === "writing" ? "Being written now" : offer.subtitle ?? "By Claude, from around the web. Takes about two minutes."}
        </span>
      </span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden="true" />
    </a>
  );
}
