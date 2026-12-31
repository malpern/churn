import { once } from "node:events";
import { createServer } from "node:http2";
import { createServer as stalledHandshake, type Socket, type AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { createHttp2ApnsSender, notDispatched } from "../src/apns.js";

for (const before of [true,false]) it.concurrent("classifies timeout " + (before ? "before TLS" : "after receipt"), async ctx => {
  let received = false;
  const http = createServer();
  http.on("stream", stream => {
    stream.on("end", () => { received = true; });
    stream.resume();
  });
  const server = before ? stalledHandshake() : http;
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => sockets.add(socket));
  server.listen(0, "127.0.0.1");
  ctx.onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  await once(server, "listening");
  const origin = (before ? "https" : "http") + "://127.0.0.1:" + (server.address() as AddressInfo).port;
  const sender = createHttp2ApnsSender({token:()=>"test",reset:()=>{}},
    {hosts:{development:origin,production:origin},timeoutMs:1000});
  ctx.onTestFinished(() => sender.close());
  const result = await sender.send({environment:"development",token:"abcd",headers:{},payload:{aps:{}}})
    .then(()=>null, error => notDispatched(error));
  expect(received).toBe(!before);
  expect(result).toBe(before);
});
