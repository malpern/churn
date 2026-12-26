import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { HomeAssistantCard } from "@/features/apple-tv/HomeAssistantCard";
import { ConnectionCard } from "@/features/connections/ConnectionCard";
import { useConnections } from "@/features/connections/use-connections";

/**
 * Household settings, for administrators: the optional extras churn can use.
 * Everything else is set up by the installer or lives in the services churn
 * wires together.
 */
export function SettingsPage() {
  const { connections, error, refetch } = useConnections();
  // `#/settings?connection=claude`, from the line on a title page.
  const [focused] = useState(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("connection"));
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-2xl font-semibold tracking-tight">Optional connections</h1>
        <p className="max-w-prose text-muted-foreground">
          Churn works without any of these. Each adds something, for everyone in the household and
          in every app.
        </p>
      </div>
      {connections ? (
        connections
          // Home Assistant has more to set up, so it has a card of its own below.
          .filter((connection) => connection.id !== "home-assistant")
          .map((connection) => (
            <ConnectionCard key={connection.id} connection={connection} focused={connection.id === focused} />
          ))
      ) : error ? (
        <div className="flex flex-wrap items-center gap-4">
          <p className="text-sm text-muted-foreground">Could not load the connections.</p>
          <Button variant="outline" onClick={() => void refetch()}>Try again</Button>
        </div>
      ) : (
        <Skeleton className="h-48 w-full" />
      )}
      <HomeAssistantCard />
    </div>
  );
}
