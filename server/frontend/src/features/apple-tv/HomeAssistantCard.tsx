import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  ApiClientError,
  chooseAppleTvs,
  connectHomeAssistant,
  disconnectHomeAssistant,
  fetchHomeAssistantSettings,
  findHomeAssistants,
  startHomeAssistantSignIn,
} from "@/api/client";
import type { HomeAssistantSettingsResponse } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { replaceHash } from "@/hooks/use-hash-route";

const QUERY_KEY = ["home-assistant-settings"];

/** What went wrong on the way back from Home Assistant's sign-in page. */
const SIGN_IN_PROBLEMS: Record<string, string> = {
  expired: "That sign-in took too long or was started in another browser. Try again.",
  refused: "Home Assistant didn’t accept the sign-in. Try again.",
  unreachable: "Churn couldn’t reach Home Assistant to finish signing in. Try again.",
  failed: "Home Assistant couldn’t finish the sign-in. Try again.",
};

/** `#/settings?home-assistant=…`, as churn's server sends the browser back. */
function signInOutcome(): string | null {
  return new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("home-assistant");
}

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
  const [outcome] = useState(signInOutcome);
  useEffect(() => {
    if (!signInOutcome()) return;
    // Once only: a reload shouldn't say it again.
    replaceHash("#/settings");
    if (outcome === "connected") toast.success("Home Assistant connected");
  }, [outcome]);
  const problem = outcome && outcome !== "connected" ? (SIGN_IN_PROBLEMS[outcome] ?? SIGN_IN_PROBLEMS.failed) : null;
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
      <CardContent className="flex flex-col gap-4">
        {problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> : null}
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
  const [byAddress, setByAddress] = useState(false);
  const { data, isPending } = useQuery({
    queryKey: ["home-assistants-found"],
    queryFn: findHomeAssistants,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const signIn = useSignIn();
  const found = data?.found ?? [];
  const cancel = onDone ? <Button type="button" variant="outline" onClick={onDone}>Cancel</Button> : null;

  if (isPending) {
    return (
      <div className="flex flex-wrap items-center gap-4">
        <p role="status" className="text-sm text-muted-foreground">Looking for Home Assistant on your network…</p>
        {cancel}
      </div>
    );
  }
  if (found.length === 0 || byAddress) {
    return (
      <AddressForm
        address={saved}
        note={found.length === 0 ? "Churn didn’t find Home Assistant on its network. Enter its address." : undefined}
        cancel={cancel ?? (found.length > 0
          ? <Button type="button" variant="outline" onClick={() => setByAddress(false)}>Back</Button>
          : null)}
        onDone={onDone}
      />
    );
  }
  return (
    <div className="flex max-w-xl flex-col gap-4">
      <ul className="flex flex-col divide-y">
        {found.map((home) => (
          <li key={home.address} className="flex items-center justify-between gap-4 py-3">
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-medium">{home.name}</span>
              <span className="truncate text-xs text-muted-foreground">{home.address}</span>
            </span>
            <Button
              aria-label={`Connect to ${home.name}`}
              disabled={signIn.isPending || signIn.isSuccess}
              onClick={() => signIn.mutate(home.address)}
            >
              Connect
            </Button>
          </li>
        ))}
      </ul>
      {signIn.error ? <FieldError>{messageOf(signIn.error, "Could not connect")}</FieldError> : null}
      <p className="text-sm text-muted-foreground">
        You sign in on Home Assistant’s own page, then come back here. Churn gets the same access
        as that user, so one who isn’t an administrator there is best.
      </p>
      <div className="flex flex-wrap gap-3">
        <Button variant="outline" onClick={() => setByAddress(true)}>Enter an address instead</Button>
        {cancel}
      </div>
    </div>
  );
}

/** Leaves for Home Assistant's sign-in page, which comes back to Settings. */
function useSignIn() {
  return useMutation({
    mutationFn: startHomeAssistantSignIn,
    onSuccess: ({ url }) => window.location.assign(url),
  });
}

function AddressForm({ address: saved, note, cancel, onDone }: {
  address: string;
  note?: string;
  cancel: ReactNode;
  onDone?: () => void;
}) {
  const queryClient = useQueryClient();
  const [address, setAddress] = useState(saved);
  const [withToken, setWithToken] = useState(false);
  const [token, setToken] = useState("");
  const signIn = useSignIn();
  const connect = useMutation({
    mutationFn: connectHomeAssistant,
    onSuccess: (data) => {
      setToken("");
      queryClient.setQueryData(QUERY_KEY, data);
      toast.success("Home Assistant connected");
      onDone?.();
    },
  });
  const error = withToken ? connect.error : signIn.error;
  const code = error instanceof ApiClientError ? error.code : null;
  const message = error ? messageOf(error, "Could not connect") : null;
  const aboutAddress = !withToken || code === "invalid_address" || code === "home_assistant_unreachable";
  const addressError = aboutAddress ? message : null;
  const tokenError = aboutAddress ? null : message;
  const busy = connect.isPending || signIn.isPending || signIn.isSuccess;
  const ready = address.trim() !== "" && (!withToken || token.trim() !== "");

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    if (withToken) connect.mutate({ address: address.trim(), token: token.trim() });
    else signIn.mutate(address.trim());
  };

  return (
    <form onSubmit={onSubmit} className="flex max-w-md flex-col gap-4">
      {note ? <p className="text-sm text-muted-foreground">{note}</p> : null}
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
        {withToken ? null : (
          <FieldDescription>
            You sign in on Home Assistant’s own page, then come back here. Churn gets the same
            access as that user, so one who isn’t an administrator there is best.
          </FieldDescription>
        )}
        {addressError ? <FieldError>{addressError}</FieldError> : null}
      </Field>
      {withToken ? (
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
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={!ready || busy}>{busy ? "Checking…" : "Connect"}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setWithToken(!withToken)}>
          {withToken ? "Sign in instead" : "Use a token instead"}
        </Button>
        {cancel}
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
