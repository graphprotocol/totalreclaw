/**
 * Reads the built files. A production build must not contain the connect page,
 * its addresses or its policy; a staging build must.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { headersWithConnect } from "../connect-csp";
import * as T from "./lib/connect/texts";

const APP = fileURLToPath(new URL("..", import.meta.url));
const VITE = join(dirname(createRequire(import.meta.url).resolve("vite/package.json")), "bin", "vite.js");
const base = readFileSync(join(APP, "public", "_headers"), "utf8");

/** What only the connect page brings. */
const MARKS = [
  T.whatItCanDo("X").slice(1),
  T.TEST_PAGE,
  "enclave-staging.totalreclaw.xyz",
  "pccs.phala.network",
  "tr-connect-v2",
  "totalreclaw-pair-v2",
  "/oauth/authorize/continue",
  "mr_service_td is not zero",
  // Settings: connected assistants.
  T.SHOW_CONNECTIONS,
  "/connections/challenge",
  "totalreclaw-connections-v1",
  // From the proof-checking library.
  "SGX-PCK-CRL-Issuer-Chain",
];

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

function build(serverUrl: string | undefined) {
  const outDir = mkdtempSync(join(tmpdir(), "tr-app-build-"));
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production" };
  delete env.VITE_SERVER_URL;
  if (serverUrl) env.VITE_SERVER_URL = serverUrl;
  execFileSync(process.execPath, [VITE, "build", "--outDir", outDir, "--emptyOutDir"], { cwd: APP, env, stdio: "pipe" });
  const files = filesUnder(outDir);
  const found = MARKS.filter((mark) =>
    files.some((file) => file.includes(mark) || readFileSync(file, "utf8").includes(mark)),
  );
  return { outDir, found, headers: readFileSync(join(outDir, "_headers"), "utf8") };
}

describe.each([
  ["production", "https://api.totalreclaw.xyz"],
  ["a build with no address set", undefined],
])("%s", (_name, serverUrl) => {
  let built: ReturnType<typeof build>;
  beforeAll(() => {
    built = build(serverUrl);
  }, 300_000);
  afterAll(() => rmSync(built.outDir, { recursive: true, force: true }));

  it("contains nothing of the connect page", () => {
    expect(built.found).toEqual([]);
  });

  it("ships public/_headers unchanged", () => {
    expect(built.headers).toBe(base);
  });
});

describe("a staging build", () => {
  let built: ReturnType<typeof build>;
  beforeAll(() => {
    built = build("https://api-staging.totalreclaw.xyz");
  }, 300_000);
  afterAll(() => rmSync(built.outDir, { recursive: true, force: true }));

  it("contains the page (so the marks above do find it)", () => {
    expect(built.found).toEqual(MARKS);
  });

  it("may reach the server and Intel's collateral, and nothing else new", () => {
    expect(built.headers).toBe(headersWithConnect(base));
    const added = " https://enclave-staging.totalreclaw.xyz https://pccs.phala.network";
    expect(built.headers).toBe(base.replace("https://api-staging.totalreclaw.xyz;", `https://api-staging.totalreclaw.xyz${added};`));
  });
});
