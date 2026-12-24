import { EventEmitter } from "node:events";

import dnsPacket from "dns-packet";
import { expect, it, vi } from "vitest";

import { findHomeAssistants } from "../src/home-assistant-discovery.js";

const network = vi.hoisted(() => ({ asked: [] as string[], bound: 0 }));

// No real network: two pretend ones, with a Home Assistant on the first.
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: () => ({
    lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
    en0: [{ family: "IPv4", internal: false, address: "192.168.1.2" }],
    docker0: [{ family: "IPv4", internal: false, address: "172.17.0.1" }],
  }),
}));
vi.mock("node:dgram", () => ({
  createSocket: () => {
    let from = "";
    const socket = Object.assign(new EventEmitter(), {
      bind: (port: number, ready: () => void) => { network.bound = port; setImmediate(ready); },
      addMembership: () => {},
      setMulticastInterface: (address: string) => { from = address; },
      close: () => {},
      // Like the real one, it leaves a little later, by the interface set then.
      send: (_: Buffer, _port: number, _to: string, sent: () => void) => setImmediate(() => {
        network.asked.push(from);
        if (from === "192.168.1.2") {
          socket.emit("message", Buffer.from("not dns"));
          socket.emit("message", dnsPacket.encode({
            type: "response",
            answers: [
              { type: "SRV", name: "Home._home-assistant._tcp.local", data: { target: "ha.local", port: 8123 } },
              { type: "A", name: "ha.local", data: "192.168.1.5" },
            ],
          }));
        }
        sent();
      }),
    });
    return socket;
  },
}));

it("asks on every network churn is on", async () => {
  expect(await findHomeAssistants()).toEqual([{ name: "Home", address: "http://192.168.1.5:8123" }]);
  expect(network.bound).toBe(5353);
  expect(network.asked).toEqual(["192.168.1.2", "172.17.0.1", "192.168.1.2", "172.17.0.1"]);
});
