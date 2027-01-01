/**
 * The connect page in a real browser (headless Chromium, virtual passkey),
 * against a server on this machine. Made-up and public test vaults only.
 *
 * It builds the app as a LOCAL build (stand-in proof, src/lib/connect/standin.ts)
 * and serves it at http://localhost:<APP_PORT>. The server and the relay must already run:
 *
 *   ENCLAVE_URL=http://127.0.0.1:<port>   the server, ENCLAVE_ENV=dev,
 *                                         ENCLAVE_ALLOW_OWNER_EOA=1
 *   RELAY_URL=http://127.0.0.1:<port>     the fake relay the server also uses
 *   APP_PORT=5173                         the server needs
 *                                         ENCLAVE_SPA_ORIGIN=http://localhost:<APP_PORT>
 *   INVITATION_CODES=<code>,<code>        when the server asks for codes
 *                                         (ENCLAVE_REQUIRE_INVITATION=1): two
 *                                         unused ones
 *
 *   node e2e/connect-local.mjs
 *
 * Nothing leaves the machine: the browser resolves no other name.
 * L3 — phrase-safety: a new phrase is read from the page only to type words of
 * it back. It is never logged and never screenshotted.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const require = createRequire(import.meta.url);
const core = require("@totalreclaw/core");

const APP = fileURLToPath(new URL("..", import.meta.url));
const VITE = join(APP, "node_modules/vite/bin/vite.js");

const loopback = (name) => {
  const value = process.env[name] ?? "";
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(value)) throw new Error(`${name} must be http://127.0.0.1:<port>`);
  return value;
};
const ENCLAVE = loopback("ENCLAVE_URL");
const RELAY = loopback("RELAY_URL");
const APP_PORT = process.env.APP_PORT ?? "5173";
// "localhost", not the address: a passkey needs a domain name.
const APP_URL = `http://localhost:${APP_PORT}`;
const PREVIEW = `http://127.0.0.1:${APP_PORT}`;

const CLIENT_ID = "grok";
const REDIRECT_URI = "https://grok.com/connectors/oauth/callback";
// The public BIP-39 test vector.
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const codes = (process.env.INVITATION_CODES ?? "").split(",").filter(Boolean);

let failed = false;
const out = (m) => console.log(`[connect-local] ${m}`);
function check(name, condition) {
  out(`${condition ? "PASS" : "FAIL"}: ${name}`);
  if (!condition) failed = true;
}

// ── the app ────────────────────────────────────────────────────────────────

const dist = mkdtempSync(join(tmpdir(), "tr-connect-local-"));
const env = { ...process.env, VITE_SERVER_URL: RELAY, VITE_CONNECT_STANDIN_HOST: new URL(ENCLAVE).host };
execFileSync(process.execPath, [VITE, "build", "--outDir", dist, "--emptyOutDir"], { cwd: APP, env, stdio: "pipe" });
// An app that already answers here is not this run's build.
if (await fetch(PREVIEW).then(() => true, () => false)) throw new Error(`port ${APP_PORT} is in use`);
const preview = spawn(
  process.execPath,
  [VITE, "preview", "--outDir", dist, "--host", "127.0.0.1", "--port", APP_PORT, "--strictPort"],
  { cwd: APP, env, stdio: "ignore" },
);
// Also when something below throws: the server must not stay behind.
process.on("exit", () => {
  preview.kill();
  rmSync(dist, { recursive: true, force: true });
});
// A signal skips "exit" unless it is turned into one.
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
for (let i = 0; ; i++) {
  if (await fetch(PREVIEW).then((r) => r.ok, () => false)) break;
  if (i > 100 || preview.exitCode !== null) throw new Error("the app does not answer");
  await new Promise((resolve) => setTimeout(resolve, 100));
}

// ── the browser ────────────────────────────────────────────────────────────

const browser = await chromium.launch({
  // A browser that is already on the machine, when Playwright's own is not.
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
});

const CORS = {
  "access-control-allow-origin": APP_URL,
  "access-control-allow-headers": "*, authorization",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
};

/** A browser of one person: its own storage and a virtual passkey with PRF. */
async function person() {
  const context = await browser.newContext();
  const codes = [];
  // The relay on this machine sends no CORS headers and computes no account.
  await context.route(`${RELAY}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(request.url());
    if (url.pathname === "/v1/smart-account") {
      const smart_account = core.smartAccountAddress(url.searchParams.get("eoa")).toLowerCase();
      return route.fulfill({ status: 200, headers: CORS, json: { smart_account } });
    }
    const response = await route.fetch();
    return route.fulfill({ response, headers: { ...response.headers(), ...CORS } });
  });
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
  // The app's own error codes: they hold no phrase and no key.
  page.on("console", (m) => m.text().startsWith("TotalReclaw:") && out(`  page says: ${m.text().slice(0, 200)}`));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      hasPrf: true,
      automaticPresenceSimulation: true,
      isUserVerified: true,
    },
  });
  return { context, page, codes, errors };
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

/** The assistant changes its code for tokens: the sign-in really ended. */
async function tokens(code, verifier) {
  const response = await fetch(`${ENCLAVE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
    }),
  });
  return response.ok ? response.json() : null;
}

const seen = (page, text, timeout = 30_000) =>
  page.getByText(text, { exact: false }).first().waitFor({ timeout }).then(() => true, () => false);
const press = (page, name) => page.getByRole("button", { name, exact: true }).click();

async function connected(who, verifier, label) {
  const back = await seen(who.page, "back at the assistant", 60_000);
  check(`${label}: back at the assistant`, back);
  const code = who.codes.at(-1);
  const got = code ? await tokens(code, verifier) : null;
  check(`${label}: the assistant gets its tokens`, !!got?.access_token);
  return got;
}

/** A new account is asked for a code, when the server asks for codes. */
async function giveCode(page, label) {
  if (!codes.length) return;
  const field = page.getByLabel("Invitation code");
  const asked = await field.waitFor({ timeout: 60_000 }).then(() => true, () => false);
  check(`${label}: the server asks for a code`, asked);
  if (!asked) return;
  await field.fill(codes.shift());
  await press(page, "Connect");
}

async function typePhrase(page) {
  await page.getByLabel("Recovery phrase").fill(PHRASE);
  await press(page, "Connect");
  // The test vault has no memories.
  if (await seen(page, "Connect anyway", 30_000)) await press(page, "Connect anyway");
}

try {
  // 1. A typed phrase.
  const first = await person();
  let verifier = await startSignIn(first.page);
  check("the page shows the assistant's name", await seen(first.page, "Connect Grok to TotalReclaw"));
  await typePhrase(first.page);
  await giveCode(first.page, "typed phrase");
  await connected(first, verifier, "typed phrase");

  // 2. A new vault, saved with the passkey.
  const second = await person();
  verifier = await startSignIn(second.page);
  await press(second.page, "I don’t have a vault yet");
  await seen(second.page, "Write this down");
  const words = await second.page.$$eval("ol li", (items) => items.map((li) => li.querySelectorAll("span")[1]?.textContent));
  check("a new phrase of 12 words", words.length === 12 && words.every(Boolean));
  await press(second.page, "I’ve written it down");
  for (const label of await second.page.locator("label").all()) {
    const asked = /#(\d+)/.exec((await label.textContent()) ?? "");
    if (asked) await label.locator("input").fill(words[Number(asked[1]) - 1]);
  }
  await press(second.page, "Continue");
  await giveCode(second.page, "new vault");
  await connected(second, verifier, "new vault");

  // 3. The vault saved in 2, with one passkey step.
  verifier = await startSignIn(second.page);
  await press(second.page, "Connect with passkey");
  const grant = await connected(second, verifier, "saved vault");

  // 4. Wrong links.
  await first.page.goto(`${APP_URL}/connect#cs=${"A".repeat(22)}&host=example.com`);
  check("another host is refused", await seen(first.page, "C1"));
  await first.page.goto("about:blank");
  await first.page.goto(`${APP_URL}/connect#cs=${"A".repeat(22)}&host=${new URL(ENCLAVE).host}`);
  check("an unknown session is a dead link", await seen(first.page, "This link no longer works."));

  // 5. The server takes the keys and the answer is lost.
  verifier = await startSignIn(first.page);
  let lost = 0;
  const complete = `${ENCLAVE}/connect/*/complete`;
  await first.page.route(complete, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    lost++;
    return route.abort("connectionreset");
  });
  await typePhrase(first.page);
  check("a lost answer says the service cannot be reached", await seen(first.page, "We can’t reach TotalReclaw right now."));
  check("the server had taken the keys", lost === 1);
  await first.page.unroute(complete);
  await press(first.page, "Connect");
  if (await seen(first.page, "Connect anyway", 10_000)) await press(first.page, "Connect anyway");
  check("the second try says to start again", await seen(first.page, "Connecting did not work."));

  // 6. Settings: see the connections and end one.
  const { page } = second;
  await page.goto(`${APP_URL}/`);
  // The vault may still be open in this tab, or ask for the passkey.
  const settings = page.locator('a[href="/settings"]');
  await settings.or(page.getByRole("button", { name: "Unlock with passkey" })).first().waitFor({ timeout: 60_000 });
  if (!(await settings.count())) await press(page, "Unlock with passkey");
  await settings.first().click({ timeout: 60_000 });
  await press(page, "Show connected assistants");
  check("Settings lists the assistant", await seen(page, "Connected to Grok"));
  page.on("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Disconnect", exact: true }).first().click();
  check("Settings says it is disconnected", await seen(page, "Disconnected Grok."));
  if (grant) {
    const refresh = await fetch(`${ENCLAVE}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refresh_token, client_id: CLIENT_ID }),
    });
    check("the assistant's token no longer works", !refresh.ok);
  }

  // 7. The account is invited: after Disconnect it connects again without a code.
  verifier = await startSignIn(page);
  await press(page, "Connect with passkey");
  await connected(second, verifier, "after Disconnect, with no code");

  const errors = [...first.errors, ...second.errors];
  check("no page errors", errors.length === 0);
  errors.forEach((e) => out(`  ${e}`));
} catch (e) {
  check(`the run ended early: ${String(e).split("\n")[0]}`, false);
} finally {
  await browser.close();
}

out(failed ? "FAILED" : "all passed");
process.exit(failed ? 1 : 0);
