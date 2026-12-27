import { BookOpenIcon, ChevronRightIcon } from "lucide-react";

import type { GuideOffer } from "@/api/types";
import { MotionImage } from "@/components/MotionImage";
import { openAtTop } from "@/features/person/CastStrip";
import { askWhenOpened } from "@/features/stories/guide-asks";
import { guideHash, storyHash } from "@/hooks/use-hash-route";

/** Under the results of a search for a subject: its films and guide, or, about a director, the way to have one written. */
export function GuideOfferCard({ offer }: { offer: GuideOffer }) {
  // A subject with a picture has films to see, so opening it asks for nothing.
  const unwritten = offer.state === "ready" && !offer.imageUrl;
  return (
    <a
      href={offer.written ? storyHash(offer.id) : guideHash(offer.id)}
      onClick={() => {
        if (unwritten) askWhenOpened(offer.id);
        openAtTop();
      }}
      className="group flex w-full max-w-xl items-center gap-4 rounded-xl border bg-card p-4 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
    >
      {offer.imageUrl ? (
        <MotionImage src={offer.imageUrl} alt="" className="aspect-3/2 w-24 shrink-0 rounded-md object-cover sm:w-28" />
      ) : (
        <BookOpenIcon className="size-6 shrink-0 text-primary" aria-hidden="true" />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">{offer.imageUrl ? offer.title : unwritten ? `Write a guide to ${offer.title}` : `A guide to ${offer.title}`}</span>
        <span className="text-sm text-muted-foreground">
          {offer.state === "writing" ? "Being written now" : offer.subtitle ?? "By Claude, from around the web. Takes about two minutes."}
        </span>
      </span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden="true" />
    </a>
  );
}
