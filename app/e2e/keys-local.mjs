/**
 * Settings and server keys in a real browser (headless Chromium, virtual
 * passkey) against a local copy of the chain (chain-standin.mjs). A new vault
 * is made in the browser; nothing of it is printed.
 *
 *   ACCOUNT_ARTIFACT=... node e2e/keys-local.mjs
 *
 * Until a core with the server-key calls is published, copy a web build of core
 * over node_modules/@totalreclaw/core/web first.
 *
 * No server runs here, so this is also the case where our server cannot be
 * reached: Settings must still list the keys of the chain and turn one off.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { DATA_EDGE, ENTRY_POINT, FACTORY, startChain, startRelay } from "./chain-standin.mjs";

const require = createRequire(import.meta.url);
const core = await import("@totalreclaw/core/web");
core.initSync({ module: readFileSync(join(dirname(require.resolve("@totalreclaw/core/web")), "totalreclaw_core_bg.wasm")) });
if (!core.encodeUpgradeAndAddSessionKey) throw new Error("this core has no server-key calls (see the header)");

const APP = fileURLToPath(new URL("..", import.meta.url));
const VITE = join(APP, "node_modules/vite/bin/vite.js");
const APP_PORT = process.env.APP_PORT ?? "5173";
const APP_URL = `http://localhost:${APP_PORT}`;

let failed = false;
const out = (m) => console.log(`[keys-local] ${m}`);
function check(name, condition) {
  out(`${condition ? "PASS" : "FAIL"}: ${name}`);
  if (!condition) failed = true;
}
const hexOf = (bytes) => `0x${Buffer.from(bytes).toString("hex")}`;
const ANYONE = "0x00000000000000000000000000000000000000aa";

const chain = await startChain();
const implementation = await chain.deployAccountCode();
const relay = await startRelay(chain);

const dist = mkdtempSync(join(tmpdir(), "tr-keys-local-"));
const env = {
  ...process.env,
  VITE_SERVER_URL: relay.url,
  // Nothing listens there: the server cannot be reached.
  VITE_CONNECT_STANDIN_HOST: "127.0.0.1:1",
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
process.on("exit", () => {
  preview.kill();
  rmSync(dist, { recursive: true, force: true });
});
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));
for (let i = 0; ; i++) {
  if (await fetch(`http://127.0.0.1:${APP_PORT}`).then((r) => r.ok, () => false)) break;
  if (i > 100 || preview.exitCode !== null) throw new Error("the app does not answer");
  await new Promise((resolve) => setTimeout(resolve, 100));
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
});

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.text().startsWith("TotalReclaw:") && out(`  page says: ${m.text().slice(0, 200)}`));
  page.on("dialog", (dialog) => void dialog.accept());
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
      hasPrf: true, automaticPresenceSimulation: true, isUserVerified: true,
    },
  });
  const seen = (text, timeout = 30_000) =>
    page.getByText(text, { exact: false }).first().waitFor({ timeout }).then(() => true, () => false);
  const press = (name) => page.getByRole("button", { name, exact: true }).click();

  // A new vault.
  await page.goto(`${APP_URL}/bootstrap`);
  await page.getByText("Create a new vault", { exact: true }).click();
  await page.getByText("Write this down").waitFor({ timeout: 30_000 });
  const words = await page.$$eval("ol li", (items) => items.map((li) => li.querySelectorAll("span")[1]?.textContent));
  await page.getByText("I’ve written it down").click();
  for (const label of await page.locator("label").all()) {
    const asked = /#(\d+)/.exec((await label.textContent()) ?? "");
    if (asked) await label.locator("input").fill(words[Number(asked[1]) - 1]);
  }
  await press("Continue");
  await page.waitForURL("**/memory", { timeout: 60_000 });

  const owner = relay.seen.owners.at(-1);
  const account = (await (await fetch(`${relay.url}/v1/smart-account?eoa=${owner}`)).json()).smart_account;

  const settings = async () => {
    await page.locator('a[href="/settings"]').first().click({ timeout: 60_000 });
  };
  const away = () => page.locator('a[href="/memory"]').first().click({ timeout: 60_000 });
  const showList = async () => {
    await away();
    await settings();
    await press("Show connected assistants");
  };

  // 1. No account on the chain yet.
  await settings();
  await press("Show connected assistants");
  check("a new account: only that the server cannot be reached", await seen("We can’t reach TotalReclaw"));

  // 2. An account of the old kind: it does not know the key list.
  const pad = (address) => address.slice(2).toLowerCase().padStart(64, "0");
  await chain.sendAs(ANYONE, FACTORY, `0x5fbfb9cf${pad(owner)}${"0".repeat(64)}`);
  check("the account now exists", (await chain.ask("eth_getCode", [account, "latest"])) !== "0x");
  await showList();
  check("an old account reads as one with no keys", await seen("We can’t reach TotalReclaw"));

  // 3. Upgraded, with one server key.
  const serverKey = hexOf(randomBytes(20));
  const validUntil = BigInt((await chain.ask("eth_getBlockByNumber", ["latest", false])).timestamp) + 30n * 86400n;
  const add = core.encodeUpgradeAndAddSessionKey(account, implementation, serverKey, DATA_EDGE, validUntil);
  await chain.sendAs(ENTRY_POINT, account, hexOf(add));
  const keysNow = async () => {
    const data = hexOf(core.encodeGetSessionKeys());
    const answer = await chain.ask("eth_call", [{ to: account, data }, "latest"]);
    return JSON.parse(core.decodeSessionKeys(Buffer.from(answer.slice(2), "hex")));
  };
  check("the chain lists the key", (await keysNow()).length === 1);
  await showList();
  check("Settings lists the key without the server", await seen(`Server key ${serverKey.slice(0, 6)}`));
  check("and says that the server cannot be reached", await seen("Our server cannot be reached"));

  // 4. Turned off with the passkey, through the EntryPoint.
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  check("Settings says the key is off and when the assistant stops", await seen("stops within a few minutes", 90_000));
  check("one operation, and it succeeded", relay.seen.operations.length === 1 && relay.seen.operations[0].success);
  check("the chain lists no key", (await keysNow()).length === 0);
  check("the page signed in with the owner key, and the operation carried that sign-in", relay.seen.logins > 0);

  check("no page errors", errors.length === 0);
  errors.forEach((e) => out(`  ${e}`));
} catch (e) {
  check(`the run ended early: ${String(e).split("\n")[0]}`, false);
} finally {
  await browser.close();
  relay.close();
  chain.stop();
}

out(failed ? "FAILED" : "all passed");
process.exit(failed ? 1 : 0);
