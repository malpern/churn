import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

import dnsPacket, { type Answer } from "dns-packet";

import { parseHomeAssistantAddress } from "./home-assistant.js";

/** A Home Assistant announcing itself on the home network. */
export interface FoundHomeAssistant {
  name: string;
  address: string;
}

export type FindHomeAssistants = () => Promise<FoundHomeAssistant[]>;

const SERVICE = "_home-assistant._tcp.local";
const MDNS_ADDRESS = "224.0.0.251";
const MDNS_PORT = 5353;
/** When to ask, in ms. Twice, because a question can get lost. */
const ASK_AT = [0, 600];
const LISTEN_MS = 1600;
const MAX_RECORDS = 500;

/**
 * Asks the network which Home Assistants there are, over Bonjour. Finding none
 * is an ordinary answer: some networks and containers don't carry it.
 */
export const findHomeAssistants: FindHomeAssistants = () =>
  new Promise((resolve) => {
    const records: Answer[] = [];
    const timers: NodeJS.Timeout[] = [];
    // The standard port, shared with whatever else listens there. From a port
    // of its own the answers come straight back, and a firewall drops them.
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      try {
        socket.close();
      } catch {
        // It never opened.
      }
      resolve(readHomeAssistants(records));
    };
    socket.on("error", finish);
    socket.on("message", (message) => {
      try {
        const packet = dnsPacket.decode(message);
        if (packet.type !== "response") return;
        records.push(...(packet.answers ?? []), ...(packet.additionals ?? []));
        if (records.length > MAX_RECORDS) finish();
      } catch {
        // Not something churn can read.
      }
    });
    socket.bind(MDNS_PORT, () => {
      const addresses = Object.values(networkInterfaces())
        .flatMap((list) => list ?? [])
        .filter((entry) => entry.family === "IPv4" && !entry.internal)
        .map((entry) => entry.address);
      const question = dnsPacket.encode({ type: "query", questions: [{ type: "PTR", name: SERVICE }] });
      for (const address of addresses) {
        try {
          socket.addMembership(MDNS_ADDRESS, address);
        } catch {
          // An interface without multicast.
        }
      }
      const ask = async () => {
        for (const address of addresses) {
          try {
            socket.setMulticastInterface(address);
            // Sent before moving on: the interface is the whole socket's, so
            // otherwise every question leaves by the last one.
            await new Promise<void>((sent) => socket.send(question, MDNS_PORT, MDNS_ADDRESS, () => sent()));
          } catch {
            // The same, or it has just closed.
          }
        }
      };
      timers.push(...ASK_AT.map((ms) => setTimeout(() => void ask(), ms)), setTimeout(finish, LISTEN_MS));
    });
  });

/** The Home Assistants in what the network answered, which anything on it can write. */
export function readHomeAssistants(records: Answer[]): FoundHomeAssistant[] {
  const found = new Map<string, FoundHomeAssistant>();
  for (const record of records) {
    if (record.type !== "SRV" || !record.name.toLowerCase().endsWith(`.${SERVICE}`)) continue;
    const about = textOf(records, record.name);
    const host = records.find((other) => other.type === "A" && same(other.name, record.data.target));
    const address =
      parseHomeAssistantAddress(about.get("internal_url") ?? "") ??
      parseHomeAssistantAddress(about.get("base_url") ?? "") ??
      (host?.type === "A" ? parseHomeAssistantAddress(`http://${host.data}:${record.data.port}`) : null);
    if (!address) continue;
    const name = (about.get("location_name") || record.name.slice(0, -SERVICE.length - 1))
      .replace(/\p{C}/gu, "")
      .trim()
      .slice(0, 80);
    found.set(address, { name: name || "Home Assistant", address });
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 10);
}

function textOf(records: Answer[], name: string): Map<string, string> {
  const about = new Map<string, string>();
  for (const record of records) {
    if (record.type !== "TXT" || !same(record.name, name)) continue;
    for (const part of Array.isArray(record.data) ? record.data : [record.data]) {
      const [, key, value] = /^([^=]+)=(.*)$/s.exec(part.toString()) ?? [];
      if (key !== undefined && value !== undefined) about.set(key, value);
    }
  }
  return about;
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
