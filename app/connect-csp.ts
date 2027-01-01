/**
 * The connect page's Content-Security-Policy, added to `dist/_headers` in the
 * builds that contain the page. `public/_headers` is the production policy and
 * is not changed. The addresses come from the page's own profile.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { PCCS_ORIGIN, STAGING_PROFILE } from "./src/lib/connect/config";

const CONNECT_ORIGINS = [...STAGING_PROFILE.enclaveHosts.map((host) => `https://${host}`), PCCS_ORIGIN];
const CONNECT_SRC = /connect-src ([^;]*);/;

/** `base` with the page's addresses in `connect-src`; throws if that directive is not there once. */
export function headersWithConnect(base: string): string {
  if (base.split(CONNECT_SRC).length !== 3) {
    throw new Error("public/_headers must hold exactly one connect-src directive");
  }
  return base.replace(CONNECT_SRC, (_all, sources: string) => `connect-src ${sources} ${CONNECT_ORIGINS.join(" ")};`);
}

export function connectCsp(): Plugin {
  let file = "";
  return {
    name: "totalreclaw-connect-csp",
    apply: "build",
    configResolved(config) {
      file = resolve(config.root, config.build.outDir, "_headers");
    },
    closeBundle() {
      writeFileSync(file, headersWithConnect(readFileSync(file, "utf8")));
    },
  };
}
