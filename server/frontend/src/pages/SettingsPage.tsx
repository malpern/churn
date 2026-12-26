import { useEffect, useState } from "react";
import { ChevronRightIcon } from "lucide-react";

import type { Connection } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { HomeAssistantSettings } from "@/features/apple-tv/HomeAssistantSettings";
import { ConnectionSettings } from "@/features/connections/ConnectionSettings";
import { useConnections } from "@/features/connections/use-connections";
import { replaceHash } from "@/hooks/use-hash-route";

/** `#/settings?connection=claude` from a title page, or Home Assistant's sign-in coming back. */
function openedByAddress(): string | null {
  const query = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  return query.has("home-assistant") ? "home-assistant" : query.get("connection");
}

/**
 * Household settings, for administrators: a list of what churn can also do,
 * and whether it does. Each opens on its own, with one thing to do there.
 */
export function SettingsPage() {
  const { connections, error, refetch } = useConnections();
  const [open, setOpen] = useState(openedByAddress);
  useEffect(() => {
    // Once only: a reload shouldn't open it again. Home Assistant's part clears its own.
    if (new URLSearchParams(window.location.hash.split("?")[1] ?? "").has("connection")) replaceHash("#/settings");
  }, []);
  const shown = connections?.find((connection) => connection.id === open);
  return (
    <div className="flex max-w-xl flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="text-muted-foreground">Extras for everyone at home. Churn works without them.</p>
      </div>
      {connections ? (
        <ul className="divide-y overflow-hidden rounded-xl border bg-card">
          {connections.map((connection) => (
            <li key={connection.id}>
              <button
                type="button"
                onClick={() => setOpen(connection.id)}
                className="flex min-h-13 w-full items-center gap-3 px-4 py-3 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted active:bg-muted"
              >
                <span className="min-w-0 flex-1">{connection.adds}</span>
                <State connection={connection} />
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : error ? (
        <div className="flex flex-wrap items-center gap-4">
          <p className="text-sm text-muted-foreground">Could not load the settings.</p>
          <Button variant="outline" onClick={() => void refetch()}>Try again</Button>
        </div>
      ) : (
        <Skeleton className="h-52 w-full rounded-xl" />
      )}
      <Dialog open={shown !== undefined} onOpenChange={(next) => { if (!next) setOpen(null); }}>
        {shown ? (
          <DialogContent className="max-h-[85dvh] gap-5 overflow-y-auto sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{shown.adds}</DialogTitle>
              <DialogDescription>{shown.detail}</DialogDescription>
            </DialogHeader>
            {shown.id === "home-assistant" ? <HomeAssistantSettings /> : <ConnectionSettings connection={shown} />}
            <p className="text-xs text-muted-foreground">
              {shown.note}
              {shown.id === "tmdb" ? " This product uses the TMDB API but is not endorsed or certified by TMDB." : null}
            </p>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}

function State({ connection }: { connection: Connection }) {
  if (connection.state === "refused") return <span className="shrink-0 text-sm text-destructive">Needs attention</span>;
  const on = connection.state === "connected" && connection.ai?.enabled !== false;
  return <span className="shrink-0 text-sm text-muted-foreground">{on ? "On" : "Off"}</span>;
}
