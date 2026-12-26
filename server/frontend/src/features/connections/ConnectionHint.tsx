import { useMutation } from "@tanstack/react-query";
import { XIcon } from "lucide-react";

import { stopSuggestingConnection } from "@/api/client";
import { Button } from "@/components/ui/button";
import { openAtTop } from "@/features/person/CastStrip";

import { useConnections, useConnectionsChanged } from "./use-connections";

/** What a title page may offer, the most useful first. */
const OFFERS = [
  { id: "mdblist", text: "Add ratings and reviews", kinds: ["movie", "show"] },
  { id: "claude", text: "Add recommendations", kinds: ["movie"] },
];

/**
 * One quiet line at the end of a title page, leading to something optional.
 * Never more than one. The server decides whether it may show at all: only to
 * an administrator, only once churn is in use, and never again once dismissed.
 */
export function ConnectionHint({ kind }: { kind: "movie" | "show" }) {
  const { connections } = useConnections();
  const changed = useConnectionsChanged();
  const dismiss = useMutation({ mutationFn: stopSuggestingConnection, onSuccess: changed });
  const offer = OFFERS.find(({ id, kinds }) =>
    kinds.includes(kind) && connections?.some((connection) => connection.id === id && connection.suggest));
  if (!offer) return null;
  return (
    <p className="flex items-center gap-1 text-sm text-muted-foreground">
      <a
        href={`#/settings?connection=${offer.id}`}
        onClick={openAtTop}
        className="underline-offset-4 hover:text-foreground hover:underline focus-visible:underline"
      >
        {offer.text}
      </a>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-muted-foreground"
        aria-label={`Don’t suggest this again: ${offer.text}`}
        disabled={dismiss.isPending}
        onClick={() => dismiss.mutate(offer.id)}
      >
        <XIcon />
      </Button>
    </p>
  );
}
