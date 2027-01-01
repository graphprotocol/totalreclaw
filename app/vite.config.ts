/// <reference types="vitest" />
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { connectCsp } from "./connect-csp";
import { hasConnectPage, hasStandIn, standInAccount } from "./src/lib/connect/config";

export default defineConfig(({ mode }) => {
  // Only a staging build has the connect page, and a local build that takes a
  // stand-in proof (src/lib/connect/config.ts).
  const env = loadEnv(mode, fileURLToPath(new URL(".", import.meta.url)), "VITE_");
  const connectPage = hasConnectPage(env.VITE_SERVER_URL);
  const standIn = hasStandIn(env.VITE_SERVER_URL, env.VITE_CONNECT_STANDIN_HOST) ? env.VITE_CONNECT_STANDIN_HOST : "";
  return {
    plugins: [react(), ...(connectPage ? [connectCsp()] : [])],
    optimizeDeps: {
      // The web-target WASM package resolves its .wasm via
      // `new URL('…_bg.wasm', import.meta.url)`; esbuild pre-bundling would
      // break that in dev. Build (Rollup) handles it natively as an asset.
      exclude: ["@totalreclaw/core"],
    },
    build: {
      target: "es2022",
      sourcemap: true,
    },
    define: {
      global: "globalThis",
      __CONNECT_PAGE__: JSON.stringify(connectPage || standIn !== ""),
      __CONNECT_STANDIN__: JSON.stringify(standIn),
      // Server keys need the new account code, which only a local chain has.
      __CONNECT_ACCOUNT__: JSON.stringify(standInAccount(standIn, env.VITE_CONNECT_STANDIN_ACCOUNT)),
    },
    test: {
      environment: "node",
    },
  };
});
