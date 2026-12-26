import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CheckIcon, CircleAlertIcon, ExternalLinkIcon } from "lucide-react";
import { toast } from "sonner";

import {
  ApiClientError,
  connectWithKey,
  disconnectService,
  pollConnectionCode,
  saveAiOptions,
  startConnectionCode,
} from "@/api/client";
import type { Connection } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

import { useConnectionsChanged } from "./use-connections";

/** One optional account: what it adds, what it is sent, and a way in and out. */
export function ConnectionCard({ connection, focused }: { connection: Connection; focused: boolean }) {
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused) card.current?.scrollIntoView({ block: "center" });
  }, [focused]);
  const headingId = `connection-${connection.id}`;
  return (
    <Card ref={card} role="group" aria-labelledby={headingId} className={focused ? "ring-2 ring-ring" : undefined}>
      <CardHeader>
        <CardTitle id={headingId}>{connection.adds}</CardTitle>
        <CardDescription className="max-w-prose">{connection.detail}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <dl className="grid max-w-prose gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-muted-foreground">Uses</dt><dd>{connection.name}</dd>
          <dt className="text-muted-foreground">Cost</dt><dd>{connection.cost}</dd>
          <dt className="text-muted-foreground">What it’s sent</dt><dd>{connection.sends}</dd>
        </dl>
        {connection.state === "off" ? <Connect connection={connection} /> : <Connected connection={connection} />}
        {connection.id === "tmdb" ? (
          <p className="text-xs text-muted-foreground">
            This product uses the TMDB API but is not endorsed or certified by TMDB.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Connect({ connection, onDone }: { connection: Connection; onDone?: () => void }) {
  const [withKey, setWithKey] = useState(!connection.methods.includes("code"));
  if (withKey) return <KeyForm connection={connection} onDone={onDone} />;
  return <CodeSignIn connection={connection} onUseKey={() => setWithKey(true)} onDone={onDone} />;
}

function KeyForm({ connection, onDone }: { connection: Connection; onDone?: () => void }) {
  const changed = useConnectionsChanged();
  const [value, setValue] = useState("");
  const save = useMutation({
    mutationFn: (apiKey: string) => connectWithKey(connection.id, apiKey),
    onSuccess: (data) => {
      setValue("");
      changed(data);
      toast.success(`${connection.name} connected`);
      onDone?.();
    },
  });
  const error = save.error ? messageOf(save.error, "Could not save the key") : null;
  const id = `${connection.id}-key`;
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) save.mutate(value.trim());
  };
  return (
    <form onSubmit={onSubmit} className="flex max-w-md flex-col gap-4">
      <Field data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor={id}>{connection.name} API key</FieldLabel>
        <Input
          id={id}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-invalid={error ? true : undefined}
        />
        <FieldDescription>
          Copy one from{" "}
          <a href={connection.keyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-4">
            your {connection.name} account
            <ExternalLinkIcon className="size-3" aria-hidden="true" />
          </a>
          . Churn checks it before saving, and keeps it on your server.
        </FieldDescription>
        {error ? <FieldError>{error}</FieldError> : null}
      </Field>
      <div>
        <Button type="submit" disabled={!value.trim() || save.isPending}>
          {save.isPending ? "Checking…" : `Connect ${connection.name}`}
        </Button>
      </div>
    </form>
  );
}

const ENDED: Record<string, string> = {
  denied: "The sign-in was declined.",
  expired: "That code ran out. Get a new one.",
};

function CodeSignIn({ connection, onUseKey, onDone }: { connection: Connection; onUseKey: () => void; onDone?: () => void }) {
  const changed = useConnectionsChanged();
  const start = useMutation({ mutationFn: startConnectionCode });
  const code = start.data;
  const poll = useQuery({
    queryKey: ["connection-code", code?.id],
    queryFn: () => pollConnectionCode(code!.id),
    enabled: code !== undefined,
    refetchInterval: (query) => (query.state.data && query.state.data.state !== "waiting" ? false : 3000),
  });
  const state = code ? poll.data?.state : undefined;
  useEffect(() => {
    if (state !== "connected") return;
    toast.success(`${connection.name} connected`);
    changed();
    onDone?.();
    // Once, when it connects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  const problem = start.error ? messageOf(start.error, "Could not start signing in") : state ? ENDED[state] : undefined;
  if (code && !problem) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p className="text-sm">
          Your code is <strong className="font-mono text-lg tracking-widest">{code.code}</strong>
        </p>
        <Button asChild>
          <a href={code.url} target="_blank" rel="noreferrer">
            Approve on {connection.name}
            <ExternalLinkIcon data-icon="inline-end" />
          </a>
        </Button>
        <p role="status" className="text-sm text-muted-foreground">Waiting for you to approve it…</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-start gap-3">
      {problem ? <FieldError>{problem}</FieldError> : null}
      <div className="flex flex-wrap gap-3">
        <Button disabled={start.isPending} onClick={() => start.mutate()}>Sign in with {connection.name}</Button>
        <Button variant="ghost" onClick={onUseKey}>Paste a key instead</Button>
      </div>
    </div>
  );
}

function Connected({ connection }: { connection: Connection }) {
  const changed = useConnectionsChanged();
  const [replacing, setReplacing] = useState(false);
  const remove = useMutation({
    mutationFn: () => disconnectService(connection.id),
    onSuccess: (data) => {
      changed(data);
      toast.success(`${connection.name} disconnected`);
    },
    onError: () => toast.error("Could not disconnect"),
  });
  const refused = connection.state === "refused";
  const added = [
    connection.addedBy ? `by ${connection.addedBy}` : null,
    connection.addedAt ? `on ${formatDay(connection.addedAt)}` : null,
  ].filter(Boolean);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <p className="flex items-center gap-2 text-sm">
          {refused ? (
            <CircleAlertIcon className="size-4 text-destructive" aria-hidden="true" />
          ) : (
            <CheckIcon className="size-4 text-primary" aria-hidden="true" />
          )}
          <span>
            {refused ? `${connection.name} no longer accepts this connection` : "Connected"}
            {!refused && added.length > 0 ? <span className="text-muted-foreground"> · added {added.join(" ")}</span> : null}
          </span>
        </p>
        <div className="flex gap-3">
          {refused && !replacing ? <Button onClick={() => setReplacing(true)}>Connect again</Button> : null}
          <Button variant="outline" disabled={remove.isPending} onClick={() => remove.mutate()}>Disconnect</Button>
        </div>
      </div>
      {replacing ? <Connect connection={connection} onDone={() => setReplacing(false)} /> : null}
      {connection.ai ? <AiOptions ai={connection.ai} /> : null}
    </div>
  );
}

function AiOptions({ ai }: { ai: NonNullable<Connection["ai"]> }) {
  const changed = useConnectionsChanged();
  const [limit, setLimit] = useState(String(ai.monthlyLimitCents / 100));
  const save = useMutation({
    mutationFn: saveAiOptions,
    onSuccess: changed,
    onError: (error) => toast.error(messageOf(error, "Could not save")),
  });
  const cents = Math.round(Number(limit) * 100);
  const valid = Number.isInteger(cents) && cents >= 100 && cents <= 10_000;
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (valid) save.mutate({ enabled: ai.enabled, monthlyLimitCents: cents });
  };
  return (
    <div className="flex max-w-md flex-col gap-4 border-t pt-4">
      <label className="flex items-center justify-between gap-4">
        <span className="flex flex-col">
          <span className="font-medium">Use Claude in Churn</span>
          <span className="text-sm text-muted-foreground">Anyone in the household can ask for recommendations.</span>
        </span>
        <Switch
          checked={ai.enabled}
          disabled={save.isPending}
          onCheckedChange={(enabled) => save.mutate({ enabled, monthlyLimitCents: ai.monthlyLimitCents })}
        />
      </label>
      <form onSubmit={onSubmit}>
        <Field data-invalid={valid ? undefined : true}>
          <FieldLabel htmlFor="ai-limit">Monthly limit, in dollars</FieldLabel>
          <div className="flex gap-3">
            <Input id="ai-limit" inputMode="decimal" value={limit} onChange={(event) => setLimit(event.target.value)} className="w-28" />
            <Button type="submit" variant="outline" disabled={!valid || cents === ai.monthlyLimitCents || save.isPending}>Save limit</Button>
          </div>
          {valid ? (
            <FieldDescription>About {dollars(ai.spentCents)} used this month. Churn stops asking before it goes over.</FieldDescription>
          ) : (
            <FieldError>Choose from $1 to $100.</FieldError>
          )}
        </Field>
      </form>
    </div>
  );
}

function dollars(cents: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiClientError ? error.message : fallback;
}

function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric", year: "numeric" }).format(date);
}
