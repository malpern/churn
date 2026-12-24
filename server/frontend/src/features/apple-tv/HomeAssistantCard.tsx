import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  ApiClientError,
  chooseAppleTvs,
  connectHomeAssistant,
  disconnectHomeAssistant,
  fetchHomeAssistantSettings,
} from "@/api/client";
import type { HomeAssistantSettingsResponse } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";

const QUERY_KEY = ["home-assistant-settings"];

/** Optional and off by default: opening Churn on an Apple TV through Home Assistant. */
export function HomeAssistantCard() {
  const { data, error, refetch } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: fetchHomeAssistantSettings,
    // Each look asks Home Assistant, where a token it no longer takes counts
    // as a failed login. So not on every return to the window.
    refetchOnWindowFocus: false,
    retry: false,
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Home Assistant</CardTitle>
        <CardDescription className="max-w-prose">
          Optional. Lets the iPhone and iPad app play a title on an Apple TV even when Churn is
          closed there: Home Assistant opens it. Anyone signed in to Churn can then start a title
          on the TVs you turn on, and the TV doesn’t ask first.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {data ? (
          data.configured ? <Connected settings={data} /> : <ConnectForm />
        ) : error ? (
          <div className="flex flex-wrap items-center gap-4">
            <p className="text-sm text-muted-foreground">Could not load this setting.</p>
            <Button variant="outline" onClick={() => void refetch()}>Try again</Button>
          </div>
        ) : (
          <Skeleton className="h-9 w-full max-w-md" />
        )}
      </CardContent>
    </Card>
  );
}

function ConnectForm({ address: saved = "", onDone }: { address?: string; onDone?: () => void }) {
  const queryClient = useQueryClient();
  const [address, setAddress] = useState(saved);
  const [token, setToken] = useState("");
  const connect = useMutation({
    mutationFn: connectHomeAssistant,
    onSuccess: (data) => {
      setToken("");
      queryClient.setQueryData(QUERY_KEY, data);
      toast.success("Home Assistant connected");
      onDone?.();
    },
  });
  const code = connect.error instanceof ApiClientError ? connect.error.code : null;
  const message = connect.error ? messageOf(connect.error, "Could not connect") : null;
  const addressError = code === "invalid_address" || code === "home_assistant_unreachable" ? message : null;
  const tokenError = addressError ? null : message;

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (address.trim() && token.trim()) connect.mutate({ address: address.trim(), token: token.trim() });
  };

  return (
    <form onSubmit={onSubmit} className="flex max-w-md flex-col gap-4">
      <Field data-invalid={addressError ? true : undefined}>
        <FieldLabel htmlFor="home-assistant-address">Address</FieldLabel>
        <Input
          id="home-assistant-address"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="http://homeassistant.local:8123"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          aria-invalid={addressError ? true : undefined}
        />
        {addressError ? <FieldError>{addressError}</FieldError> : null}
      </Field>
      <Field data-invalid={tokenError ? true : undefined}>
        <FieldLabel htmlFor="home-assistant-token">Long-lived access token</FieldLabel>
        <Input
          id="home-assistant-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(event) => setToken(event.target.value)}
          aria-invalid={tokenError ? true : undefined}
        />
        <FieldDescription>
          In Home Assistant, open your profile, then Security, and create one at the bottom. A
          user who isn’t an administrator there is enough. Churn keeps it on the server and never
          sends it to an app or a browser.
        </FieldDescription>
        {tokenError ? <FieldError>{tokenError}</FieldError> : null}
      </Field>
      <div className="flex gap-3">
        <Button type="submit" disabled={!address.trim() || !token.trim() || connect.isPending}>
          {connect.isPending ? "Checking…" : "Connect"}
        </Button>
        {onDone ? <Button type="button" variant="outline" onClick={onDone}>Cancel</Button> : null}
      </div>
    </form>
  );
}

function Connected({ settings }: { settings: HomeAssistantSettingsResponse }) {
  const queryClient = useQueryClient();
  const [reconnecting, setReconnecting] = useState(false);
  const choose = useMutation({
    mutationFn: chooseAppleTvs,
    onSuccess: (data) => queryClient.setQueryData(QUERY_KEY, data),
    onError: (error) => toast.error(messageOf(error, "Could not save that")),
  });
  const disconnect = useMutation({
    mutationFn: disconnectHomeAssistant,
    onSuccess: (data) => {
      queryClient.setQueryData(QUERY_KEY, data);
      toast.success("Home Assistant disconnected");
    },
    onError: () => toast.error("Could not disconnect"),
  });
  if (reconnecting) return <ConnectForm address={settings.address} onDone={() => setReconnecting(false)} />;

  const chosen = settings.tvs.filter((tv) => tv.chosen).map((tv) => tv.id);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <p className="min-w-0 text-sm break-words">
          {settings.problem ?? "Connected"}
          <span className="text-muted-foreground"> · {settings.address}</span>
        </p>
        <div className="flex gap-3">
          <Button variant="outline" onClick={() => setReconnecting(true)}>Change</Button>
          <Button variant="outline" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>
            Disconnect
          </Button>
        </div>
      </div>
      {settings.tvs.length > 0 ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            Turn on the Apple TVs to play on. Other players are listed too, but can’t open Churn.
          </p>
          <ul className="flex flex-col divide-y">
            {settings.tvs.map((tv) => (
              <li key={tv.id} className="flex items-center justify-between gap-4 py-3">
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{tv.name}</span>
                  <span className="truncate text-xs text-muted-foreground">{tv.id}</span>
                </span>
                <Switch
                  checked={tv.chosen}
                  disabled={choose.isPending}
                  aria-label={`Play on ${tv.name}`}
                  onCheckedChange={(on) =>
                    choose.mutate(on ? [...chosen, tv.id] : chosen.filter((id) => id !== tv.id))
                  }
                />
              </li>
            ))}
          </ul>
        </div>
      ) : settings.problem ? null : (
        <p className="text-sm text-muted-foreground">
          Home Assistant has no Apple TVs yet. Add its Apple TV integration first.
        </p>
      )}
    </div>
  );
}

function messageOf(error: Error, otherwise: string): string {
  return error instanceof ApiClientError ? error.message : otherwise;
}
