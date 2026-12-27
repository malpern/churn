import { Fragment } from "react";

import type { SearchResult } from "@/api/types";
import { openAtTop } from "@/features/person/CastStrip";
import { movieHash, storyHash } from "@/hooks/use-hash-route";

import { parseInline, type StoryInline } from "./story-text";

const LINK =
  "font-medium text-foreground underline decoration-primary/60 underline-offset-4 outline-none hover:decoration-primary focus-visible:ring-2 focus-visible:ring-ring";

interface StoryTextProps {
  text: string;
  titles: Map<string, SearchResult>;
}

/** A line of a story, with its links live. */
export function StoryText({ text, titles }: StoryTextProps) {
  return <Inline pieces={parseInline(text)} titles={titles} />;
}

function Inline({ pieces, titles }: { pieces: StoryInline[]; titles: Map<string, SearchResult> }) {
  return pieces.map((piece, index) => {
    if (piece.type === "text") return <Fragment key={index}>{piece.text}</Fragment>;
    const children = <Inline pieces={piece.children} titles={titles} />;
    if (piece.type === "strong") return <strong key={index} className="font-semibold text-foreground">{children}</strong>;
    if (piece.type === "em") return <em key={index}>{children}</em>;
    if (piece.href.startsWith("story:")) {
      return (
        <a key={index} href={storyHash(piece.href.slice("story:".length))} onClick={openAtTop} className={LINK}>
          {children}
        </a>
      );
    }
    if (!piece.href.startsWith("movie:")) {
      return (
        <a key={index} href={piece.href} target="_blank" rel="noreferrer" className={LINK}>
          {children}
        </a>
      );
    }
    const title = titles.get(piece.href);
    // A movie churn couldn't look up has nowhere to go.
    if (!title) return <Fragment key={index}>{children}</Fragment>;
    if (title.radarrId !== undefined) {
      return (
        <a key={index} href={movieHash("radarr", String(title.radarrId))} onClick={openAtTop} className={LINK}>
          {children}
        </a>
      );
    }
    return (
      // A link, not a button: a button can't wrap with the text around it.
      <a
        key={index}
        href={window.location.hash}
        className={LINK}
        onClick={(event) => {
          event.preventDefault();
          showCard(title.key);
        }}
      >
        {children}
      </a>
    );
  });
}

export function storyCardId(key: string): string {
  return `story-${key.replace(":", "-")}`;
}

/** A movie the library lacks has no page of its own here, so its link goes to its card. */
function showCard(key: string) {
  const card = document.getElementById(storyCardId(key));
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  card?.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
  card?.focus({ preventScroll: true });
}
