import { CaptionsIcon, CaptionsOffIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface CaptionsButtonProps {
  /** Whether the video has any text tracks to show. */
  available: boolean;
  on: boolean;
  /** The track that is showing, for the label. */
  trackLabel?: string;
  onToggle: () => void;
  portalContainer?: HTMLElement | null;
}

/**
 * Closed captions in one press. Pressed (peach) while captions show; the
 * settings menu still picks the track. Without text tracks it stays in place,
 * disabled, and says why.
 */
export function CaptionsButton({ available, on, trackLabel, onToggle, portalContainer }: CaptionsButtonProps) {
  const label = !available
    ? "No captions for this video"
    : on
      ? `Turn captions off${trackLabel ? ` (${trackLabel})` : ""}`
      : "Turn captions on";

  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant={on ? "default" : "outline"}
            size="icon"
            className={cn("size-12", !available && "cursor-not-allowed opacity-50 hover:bg-transparent")}
            aria-label="Captions"
            aria-pressed={available ? on : undefined}
            aria-disabled={!available || undefined}
            aria-keyshortcuts={available ? "c" : undefined}
            onClick={() => {
              if (available) onToggle();
            }}
          >
            {on ? <CaptionsIcon className="size-5" /> : <CaptionsOffIcon className="size-5" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top" container={portalContainer ?? undefined}>
          {label}
          {available ? <kbd data-slot="kbd" className="ml-1 rounded-sm bg-background/20 px-1 font-mono">C</kbd> : null}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
