import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import { demoApi } from "./demo/demo-api";

// The dev API listens on 4001 by default (see the backend `dev` script) so a
// local docker-compose stack, whose dashboard container publishes 4000 on the
// host network, can keep running alongside `npm run dev`. Set `PORT` to point
// both the backend and this proxy somewhere else; production keeps using 4000.
const apiPort = process.env.PORT?.trim() || "4001";

// `vite --mode demo` serves made-up data instead of proxying to a backend:
// for looking at the UI, and for the browser tests in e2e/.
export default defineConfig(({ mode }) => ({
  plugins: [...(mode === "demo" ? [demoApi()] : []), react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    // Bind all interfaces so the dev UI is reachable from the LAN (and the
    // tailnet). Override with `--host 127.0.0.1` for a loopback-only session.
    host: true,
    port: 5173,
    // Passkeys need a secure origin with a real hostname, so remote sessions
    // reach this server through `tailscale serve` (https://<machine>.ts.net).
    allowedHosts: [".ts.net"],
    proxy: mode === "demo" ? undefined : {
      // Preserve the browser's Host header so the backend's same-origin CSRF
      // check sees the Vite dev origin instead of the API target.
      "/api": { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
    },
  },
}));
