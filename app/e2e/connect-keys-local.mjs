/**
 * Connecting to a server with a key of its own, in a real browser (headless
 * Chromium, virtual passkey): the server on this machine, a local copy of the
 * chain and a stand-in relay (chain-standin.mjs). Made-up vaults only; no
 * phrase is printed.
 *
 *   ACCOUNT_ARTIFACT=... PYTHON=<python with the server's packages> \
 *     node e2e/connect-keys-local.mjs
 *
 * Until a core with the server-key calls is published, copy a web build of core
 * over node_modules/@totalreclaw/core/web first.
 *
 * The script starts the server itself (ENCLAVE_DIR, default ../enclave), with
 * its chain node changed in that process only, as tests/local_run.py does.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { FACTORY, startChain, startRelay } from "./chain-standin.mjs";

const require = createRequire(import.meta.url);
const core = await import("@totalreclaw/core/web");
core.initSync({ module: readFileSync(join(dirname(require.resolve("@totalreclaw/core/web")), "totalreclaw_core_bg.wasm")) });
if (!core.encodeGetSessionKeys) throw new Error("this core has no server-key calls (see the header)");

const APP = fileURLToPath(new URL("..", import.meta.url));
const VITE = join(APP, "node_modules/vite/bin/vite.js");
const ENCLAVE_DIR = process.env.ENCLAVE_DIR ?? join(APP, "../enclave");
const APP_PORT = process.env.APP_PORT ?? "5173";
const APP_URL = `http://localhost:${APP_PORT}`;
const CLIENT_ID = "grok";
const REDIRECT_URI = "https://grok.com/connectors/oauth/callback";
const UPGRADE = "Connecting upgrades your account contract to allow revocable access; your address does not change.";
const NEW_KEY = "Our server gets a key that can save to your vault for 90 days. You can turn it off in Settings.";

let failed = false;
const out = (m) => console.log(`[connect-keys-local] ${m}`);
function check(name, condition) {
  out(`${condition ? "PASS" : "FAIL"}: ${name}`);
  if (!condition) failed = true;
}
const hexOf = (bytes) => `0x${Buffer.from(bytes).toString("hex")}`;
const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

// A free port: an anvil of another run on a fixed one would be taken for ours.
const chain = await startChain({ port: await freePort() });
const implementation = await chain.deployAccountCode();
const relay = await startRelay(chain);

// ── the server ─────────────────────────────────────────────────────────────

const folder = mkdtempSync(join(tmpdir(), "tr-connect-keys-"));
process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
const serverPort = await freePort();
const ENCLAVE = `http://127.0.0.1:${serverPort}`;
const LAUNCH = `
import sys
from totalreclaw import userop
userop._CHAIN_RPCS[100] = sys.argv.pop(1)
from totalreclaw_enclave.__main__ import main
raise SystemExit(main())
`;
const kept = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TOTALRECLAW|ENCLAVE)_/.test(k)));
const server = spawn(process.env.PYTHON ?? "python3", ["-c", LAUNCH, chain.url], {
  cwd: ENCLAVE_DIR,
  env: {
    ...kept,
    PYTHONPATH: [process.env.PYTHONPATH, join(ENCLAVE_DIR, "src"), join(ENCLAVE_DIR, "../python/src")]
      .filter(Boolean)
      .join(":"),
    ENCLAVE_ENV: "dev",
    ENCLAVE_PUBLIC_URL: ENCLAVE,
    ENCLAVE_PORT: String(serverPort),
    ENCLAVE_DB_PATH: join(folder, "enclave.sqlite3"),
    ENCLAVE_RELAY_URL: relay.url,
    ENCLAVE_SPA_ORIGIN: APP_URL,
    ENCLAVE_SESSION_KEYS: "1",
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let serverLog = "";
server.stderr.on("data", (part) => (serverLog = (serverLog + part).slice(-4000)));
process.on("exit", () => server.kill());
for (let i = 0; ; i++) {
  if (await fetch(`${ENCLAVE}/healthz`).then((r) => r.ok, () => false)) break;
  if (i > 600 || server.exitCode !== null) throw new Error(`the server does not answer: ${serverLog}`);
  await pause(200);
}

// ── the app ────────────────────────────────────────────────────────────────

const dist = join(folder, "app");
const env = {
  ...process.env,
  VITE_SERVER_URL: relay.url,
  VITE_CONNECT_STANDIN_HOST: new URL(ENCLAVE).host,
  VITE_CONNECT_STANDIN_ACCOUNT: implementation,
};
// Not execFileSync: the relay runs in this process and must stay responsive.
await new Promise((resolve, reject) =>
  spawn(process.execPath, [VITE, "build", "--outDir", dist, "--emptyOutDir"], { cwd: APP, env, stdio: "ignore" }).on(
    "exit",
    (code) => (code === 0 ? resolve() : reject(new Error("the build failed"))),
  ),
);
if (await fetch(APP_URL).then(() => true, () => false)) throw new Error(`port ${APP_PORT} is in use`);
const preview = spawn(
  process.execPath,
  [VITE, "preview", "--outDir", dist, "--host", "127.0.0.1", "--port", APP_PORT, "--strictPort"],
  { cwd: APP, env, stdio: "ignore" },
);
process.on("exit", () => preview.kill());
for (let i = 0; ; i++) {
  if (await fetch(`http://127.0.0.1:${APP_PORT}`).then((r) => r.ok, () => false)) break;
  if (i > 100 || preview.exitCode !== null) throw new Error("the app does not answer");
  await pause(100);
}

// ── the browser ────────────────────────────────────────────────────────────

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
});

/** A browser of one person: its own storage and a virtual passkey with PRF. */
async function person() {
  const context = await browser.newContext();
  const codes = [];
  // The last step sends the browser to the assistant's site: keep the code instead.
  await context.route(`${ENCLAVE}/oauth/authorize/continue**`, async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const location = response.headers()["location"] ?? "";
    if (location.startsWith(REDIRECT_URI)) codes.push(new URL(location).searchParams.get("code"));
    return route.fulfill({ status: 200, contentType: "text/plain", body: "back at the assistant" });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.text().startsWith("TotalReclaw:") && out(`  page says: ${m.text().slice(0, 200)}`));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
      hasPrf: true, automaticPresenceSimulation: true, isUserVerified: true,
    },
  });
  return { page, codes, errors };
}

/** The assistant starts a sign-in: the server sends the browser to the page. */
async function startSignIn(page) {
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "local-run",
  });
  await page.goto(`${ENCLAVE}/oauth/authorize?${query}`);
  return verifier;
}

const seen = (page, text, timeout = 30_000) =>
  page.getByText(text, { exact: false }).first().waitFor({ timeout }).then(() => true, () => false);
const press = (page, name) => page.getByRole("button", { name, exact: true }).click();

async function connected(who, verifier, label) {
  check(`${label}: back at the assistant`, await seen(who.page, "back at the assistant", 90_000));
  const response = await fetch(`${ENCLAVE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: who.codes.at(-1) ?? "",
      code_verifier: verifier,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
    }),
  });
  check(`${label}: the assistant gets its tokens`, response.ok);
  return response.ok ? (await response.json()).refresh_token : undefined;
}

/** True while the assistant can go on with its sign-in; the next token replaces the one given. */
async function stillSignedIn(grant) {
  const response = await fetch(`${ENCLAVE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant, client_id: CLIENT_ID }),
  });
  return response.ok;
}

/** The keys that the account lists on the chain. */
async function keysOf(account) {
  const data = hexOf(core.encodeGetSessionKeys());
  const answer = await chain.ask("eth_call", [{ to: account, data }, "latest"]);
  return JSON.parse(core.decodeSessionKeys(Buffer.from(answer.slice(2), "hex")));
}
const accountOf = async (owner) =>
  (await (await fetch(`${relay.url}/v1/smart-account?eoa=${owner}`)).json()).smart_account;

try {
  // 1. A new vault: the account does not exist yet.
  const first = await person();
  let verifier = await startSignIn(first.page);
  await press(first.page, "I don’t have a vault yet");
  await seen(first.page, "Write this down");
  const words = await first.page.$$eval("ol li", (items) => items.map((li) => li.querySelectorAll("span")[1]?.textContent));
  await press(first.page, "I’ve written it down");
  for (const label of await first.page.locator("label").all()) {
    const asked = /#(\d+)/.exec((await label.textContent()) ?? "");
    if (asked) await label.locator("input").fill(words[Number(asked[1]) - 1]);
  }
  await press(first.page, "Continue");
  check("new vault: the upgrade is asked for in the approved words", await seen(first.page, UPGRADE, 60_000));
  check("new vault: and that it stays, with the new key", await seen(first.page, `This upgrade stays. ${NEW_KEY}`));
  check("new vault: nothing is on the chain before the agreement", relay.seen.operations.length === 0);
  await press(first.page, "Connect");
  const olderGrant = await connected(first, verifier, "new vault");
  check("new vault: one operation, and it succeeded", relay.seen.operations.length === 1 && relay.seen.operations[0].success);
  const account = await accountOf(relay.seen.owners.at(-1));
  const [olderKey, ...more] = await keysOf(account);
  check("new vault: the account lists one key", olderKey !== undefined && more.length === 0);

  // 2. The same vault with its passkey: upgraded already, asked for the key only.
  verifier = await startSignIn(first.page);
  await press(first.page, "Connect with passkey");
  check("passkey: the new key is asked for", await seen(first.page, NEW_KEY, 60_000));
  check("passkey: no upgrade is spoken of", !(await seen(first.page, UPGRADE, 1_000)));
  await press(first.page, "Connect");
  const newerGrant = await connected(first, verifier, "passkey");
  const both = await keysOf(account);
  check("passkey: the account lists two keys", both.length === 2);

  // Settings: turning one connection off ends that one and no other. The list
  // has the newest first, so the second Disconnect is the older connection.
  const asked = [];
  first.page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/connections")) asked.push(`${request.method()} ${pathname}`);
  });
  await first.page.goto(`${APP_URL}/`);
  const settings = first.page.locator('a[href="/settings"]');
  await settings.or(first.page.getByRole("button", { name: "Unlock with passkey" })).first().waitFor({ timeout: 60_000 });
  if (!(await settings.count())) await press(first.page, "Unlock with passkey");
  await settings.first().click({ timeout: 60_000 });
  await press(first.page, "Show connected assistants");
  check("Settings: lists both connections", await seen(first.page, "Connected to Grok"));
  const buttons = first.page.getByRole("button", { name: "Disconnect", exact: true });
  check("Settings: one Disconnect for each", (await buttons.count()) === 2);
  first.page.on("dialog", (dialog) => void dialog.accept());
  await buttons.nth(1).click();
  check("Settings: says it is disconnected", await seen(first.page, "Disconnected Grok.", 90_000));
  const left = await keysOf(account);
  check("Settings: the chain no longer lists the older key, and still lists the newer", left.length === 1 &&
    left[0].key !== olderKey.key && both.some((e) => e.key === left[0].key));
  check("Settings: the older assistant is signed out", !(await stillSignedIn(olderGrant)));
  check("Settings: the newer assistant goes on", await stillSignedIn(newerGrant));
  const sealedOnly = ["GET /connections/proof", "POST /connections/challenge", "POST /connections/sealed"];
  check("Settings: reads the proof first, and sends the rest sealed", asked[0] === sealedOnly[0] &&
    asked.includes(sealedOnly[2]) && asked.every((a) => sealedOnly.includes(a)));

  // 3. A typed phrase whose account is of the old kind.
  const second = await person();
  const phrase = generateMnemonic(wordlist);
  const owner = core.deriveEoa(phrase).address.toLowerCase();
  const pad = (address) => address.slice(2).toLowerCase().padStart(64, "0");
  await chain.sendAs("0x00000000000000000000000000000000000000aa", FACTORY, `0x5fbfb9cf${pad(owner)}${"0".repeat(64)}`);
  verifier = await startSignIn(second.page);
  await second.page.getByLabel("Recovery phrase").fill(phrase);
  await press(second.page, "Connect");
  if (await seen(second.page, "Connect anyway", 30_000)) await press(second.page, "Connect anyway");
  check("old account: the upgrade is asked for", await seen(second.page, UPGRADE, 60_000));
  await press(second.page, "Connect");
  await connected(second, verifier, "old account");
  check("old account: it lists one key", (await keysOf(await accountOf(owner))).length === 1);

  check("no page errors", first.errors.length + second.errors.length === 0);
  [...first.errors, ...second.errors].forEach((e) => out(`  ${e}`));
} catch (e) {
  check(`the run ended early: ${String(e).split("\n")[0]}`, false);
} finally {
  await browser.close();
  relay.close();
  chain.stop();
  server.kill();
}

if (failed) out(serverLog.split("\n").filter((l) => /connect\.|Error/.test(l)).slice(-15).join("\n"));
out(failed ? "FAILED" : "all passed");
process.exit(failed ? 1 : 0);
