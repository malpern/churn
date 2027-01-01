import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlertIcon } from "lucide-react";

import { fetchActivity } from "@/api/client";
import type { BlockedDownloadEvent } from "@/api/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

const DISMISSED_KEY = "churn:dismissed-blocked-downloads";

/** Not the id: the server counts from 1 again after a restart. */
function noticeKey(event: BlockedDownloadEvent): string {
  return `${event.at} ${event.name}`;
}

function readDismissed(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Shown above every page: the library watcher cancels an executable release
 * after the grab already succeeded, so the page that started it is still open
 * and must explain why the download disappeared. Shared `activity` query, so
 * the movie/show pickers also refresh once the release enters the blacklist.
 */
export function BlockedDownloadNotice() {
  const queryClient = useQueryClient();
  const [dismissed, setDismissed] = useState(readDismissed);
  const activityQuery = useQuery({
    queryKey: ["activity"],
    queryFn: fetchActivity,
    refetchInterval: 2_000,
  });
  const events = activityQuery.data?.blocked ?? [];
  const blocked = events.filter((event) => !dismissed.includes(noticeKey(event)));
  const eventKey = events.map((event) => event.id).join(",");

  useEffect(() => {
    if (eventKey === "") return;
    void queryClient.invalidateQueries({ queryKey: ["movie-releases"] });
    void queryClient.invalidateQueries({ queryKey: ["season-releases"] });
  }, [eventKey, queryClient]);

  function dismiss(event: BlockedDownloadEvent) {
    const next = [...new Set([...readDismissed(), ...dismissed, noticeKey(event)])].slice(-50);
    setDismissed(next);
    try {
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
    } catch {
      // Private browsing may refuse; it stays dismissed on this page.
    }
  }

  if (blocked.length === 0) {
    return null;
  }
  return <BlockedNotice events={blocked} onDismiss={dismiss} />;
}

function BlockedNotice({
  events,
  onDismiss,
}: {
  events: BlockedDownloadEvent[];
  onDismiss: (event: BlockedDownloadEvent) => void;
}) {
  const shown = events.slice(0, 3);
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertTitle>Download cancelled: executable file detected</AlertTitle>
      <AlertDescription>
        <ul className="flex flex-col gap-2">
          {shown.map((event) => (
            <li key={event.id} className="flex flex-col gap-1">
              <span>
                <span className="font-medium text-foreground" title={event.name}>
                  {shortRelease(event.name)}
                </span>{" "}
                was deleted because it contains{" "}
                <span className="font-mono text-foreground">{event.executable}</span>, an
                executable that can install viruses. It is blocked from being downloaded
                again; pick a different version.
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="w-fit"
                aria-label={`Dismiss the notice about ${shortRelease(event.name)}`}
                onClick={() => onDismiss(event)}
              >
                Dismiss
              </Button>
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

function shortRelease(title: string): string {
  return title.length > 56 ? `${title.slice(0, 53)}…` : title;
}
