import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ExternalLinkIcon } from "lucide-react";
import { toast } from "sonner";

import {
  ApiClientError,
  connectWithKey,
  disconnectService,
  pollConnectionCode,
  saveAiOptions,
  startConnectionCode,
  turnOnConnection,
} from "@/api/client";
import type { Connection } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

import { useConnectionsChanged } from "./use-connections";

/** One optional account: a way in, or what can be changed once it's connected. */
export function ConnectionSettings({ connection }: { connection: Connection }) {
  if (connection.methods.includes("switch")) return <OnOff connection={connection} />;
  return connection.state === "off" ? <Connect connection={connection} /> : <Connected connection={connection} />;
}

/** An extra with no account, which is only on or off. */
function OnOff({ connection }: { connection: Connection }) {
  const changed = useConnectionsChanged();
  const save = useMutation({
    mutationFn: (on: boolean) => (on ? turnOnConnection(connection.id) : disconnectService(connection.id)),
    onSuccess: changed,
    onError: (error) => toast.error(messageOf(error, "Could not save")),
  });
  return (
    <label className="flex min-h-12 items-center justify-between gap-4 rounded-lg border px-3 py-2">
      {connection.adds}
      <Switch checked={connection.state === "connected"} disabled={save.isPending} onCheckedChange={(on) => save.mutate(on)} />
    </label>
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
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <Field data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor={id}>{connection.name} key</FieldLabel>
        <Input
          id={id}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="Paste your key"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-invalid={error ? true : undefined}
        />
        {error ? <FieldError>{error}</FieldError> : null}
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button asChild variant="link" className="px-0">
          <a href={connection.keyUrl} target="_blank" rel="noreferrer">
            Get a key from {connection.name}
            <ExternalLinkIcon data-icon="inline-end" />
          </a>
        </Button>
        <Button type="submit" disabled={!value.trim() || save.isPending}>
          {save.isPending ? "Checking…" : "Connect"}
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
  const remove = useMutation({
    mutationFn: () => disconnectService(connection.id),
    onSuccess: (data) => {
      changed(data);
      toast.success(`${connection.name} disconnected`);
    },
    onError: () => toast.error("Could not disconnect"),
  });
  const refused = connection.state === "refused";
  return (
    <div className="flex flex-col gap-5">
      {refused ? (
        <>
          <p role="alert" className="text-sm text-destructive">{connection.name} stopped accepting the key. Add a new one.</p>
          <Connect connection={connection} />
        </>
      ) : null}
      {connection.ai && !refused ? <AiOptions ai={connection.ai} /> : null}
      <div className="flex items-center justify-between gap-4 text-sm">
        <span className="text-muted-foreground">
          {refused ? connection.name : `Connected to ${connection.name}`}
        </span>
        <Button variant="ghost" className="-mr-2.5 text-destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
          Disconnect
        </Button>
      </div>
    </div>
  );
}

const LIMITS = [200, 500, 1000, 2000, 5000];

function AiOptions({ ai }: { ai: NonNullable<Connection["ai"]> }) {
  const changed = useConnectionsChanged();
  const save = useMutation({
    mutationFn: saveAiOptions,
    onSuccess: changed,
    onError: (error) => toast.error(messageOf(error, "Could not save")),
  });
  const limits = [...new Set([...LIMITS, ai.monthlyLimitCents])].sort((a, b) => a - b);
  return (
    <div className="flex flex-col divide-y rounded-lg border">
      <label className="flex min-h-12 items-center justify-between gap-4 px-3 py-2">
        Use Claude
        <Switch
          checked={ai.enabled}
          disabled={save.isPending}
          onCheckedChange={(enabled) => save.mutate({ enabled, monthlyLimitCents: ai.monthlyLimitCents })}
        />
      </label>
      {ai.enabled ? (
        <div className="flex min-h-12 items-center justify-between gap-4 px-3 py-2">
          <span className="flex flex-col">
            <span id="ai-limit">Monthly spending limit</span>
            <span className="text-xs text-muted-foreground">{dollars(ai.spentCents)} used this month</span>
          </span>
          <Select
            value={String(ai.monthlyLimitCents)}
            disabled={save.isPending}
            onValueChange={(cents) => save.mutate({ enabled: ai.enabled, monthlyLimitCents: Number(cents) })}
          >
            <SelectTrigger aria-labelledby="ai-limit"><SelectValue /></SelectTrigger>
            <SelectContent>
              {limits.map((cents) => <SelectItem key={cents} value={String(cents)}>{dollars(cents)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      ) : null}
    </div>
  );
}

function dollars(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency: "USD", minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiClientError ? error.message : fallback;
}
