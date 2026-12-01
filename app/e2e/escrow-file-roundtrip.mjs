/**
 * E2E: an EXISTING backup file still restores. Bootstrap, seal a file with the
 * test helper, wipe the device, restore from the file with the SAME passkey.
 * No relay backup is involved. Against STAGING.
 *
 * L3 — phrase-safety: reads the phrase from the DOM only to pass the 3-word
 * check and to seal the fixture. Never logs it.
 *
 * Run: dev server up on :5173 (VITE_SERVER_URL=staging), then
 * `node e2e/escrow-file-roundtrip.mjs`. The helper needs the dev server.
 */
import { chromium } from "@playwright/test";
import { sealBackup } from "./seal-backup.mjs";

// E2E_BASE_URL: point at a Pages preview (staging relay) instead of the dev server.
const BASE = (process.env.E2E_BASE_URL ?? "http://localhost:5173").replace(/\/$/, "");
if (/(^|\/\/)(app|api)\.totalreclaw\.xyz/.test(BASE)) throw new Error("e2e: refusing to run against production");
const out = (m) => console.log(`[e2e] ${m}`);
let failed = false;
function check(name, cond) {
  out(`${cond ? "PASS" : "FAIL"} — ${name}`);
  if (!cond) failed = true;
}

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
page.on("pageerror", (e) => out(`PAGEERROR: ${e.message}`));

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

async function readVaultRecord() {
  return page.evaluate(
    () =>
      new Promise((res) => {
        const open = indexedDB.open("keyval-store");
        open.onsuccess = () => {
          const tx = open.result.transaction("keyval", "readonly");
          const req = tx.objectStore("keyval").getAll();
          req.onsuccess = () => res(req.result.find((r) => r && r.wrapped_vault_key) ?? null);
          req.onerror = () => res(null);
        };
        open.onerror = () => res(null);
      }),
  );
}

async function wipeLocalStorage() {
  await page.evaluate(
    () =>
      new Promise((res) => {
        localStorage.clear();
        sessionStorage.clear();
        const del = indexedDB.deleteDatabase("keyval-store");
        del.onsuccess = () => res();
        del.onerror = () => res();
        del.onblocked = () => res();
      }),
  );
}

try {
  // --- 1. Bootstrap, then seal a backup file ---
  await page.goto(`${BASE}/bootstrap`, { waitUntil: "domcontentloaded" });
  await page.getByText("Create a new vault", { exact: true }).waitFor({ timeout: 15000 });
  await page.getByText("Create a new vault", { exact: true }).click();
  await page.getByText("Write this down").waitFor({ timeout: 10000 });

  const words = await page.$$eval("ol li", (lis) =>
    lis.map((li) => li.querySelectorAll("span")[1]?.textContent?.trim() ?? ""),
  );
  await page.getByText("I’ve written it down").click();
  await page.getByText("Confirm your backup").waitFor({ timeout: 10000 });
  const labels = await page.$$("label");
  for (const label of labels) {
    const span = await label.$("span");
    const txt = (await span?.textContent()) ?? "";
    const m = txt.match(/#(\d+)/);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    const input = await label.$("input");
    await input?.fill(words[n - 1]);
  }
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL("**/memory", { timeout: 30000 });
  check("bootstrap lands on a working vault", page.url().endsWith("/memory"));
  const fileJson = await sealBackup(page, words, {}); // stands in for an existing backup file

  const originalRecord = await readVaultRecord();
  const originalSmartAccount = originalRecord?.smart_account;

  // --- 2. No relay escrow request occurred on this path ---
  const requestedPaths = [];
  page.on("request", (req) => {
    try {
      requestedPaths.push(new URL(req.url()).pathname);
    } catch {
      /* ignore */
    }
  });

  // --- 3. Simulate device loss, restore from the file ---
  await wipeLocalStorage();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForURL("**/unlock", { timeout: 15000 });
  await page.getByText("I already have one", { exact: true }).click(); // front door → recovery choices
  await page.getByText("Open a backup file", { exact: true }).waitFor({ timeout: 10000 });

  const fileChooserPromise = page.waitForEvent("filechooser");
  await page.getByText("Open a backup file", { exact: true }).click();
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles({
    name: "totalreclaw-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(fileJson)),
  });

  await page.waitForURL("**/memory", { timeout: 20000 });
  check("restoreFromFile recovers to /memory with no relay backup and no phrase typed", page.url().endsWith("/memory"));

  const recoveredRecord = await readVaultRecord();
  check(
    "recovered Smart Account address is byte-identical to the original",
    !!recoveredRecord?.smart_account &&
      recoveredRecord.smart_account.toLowerCase() === originalSmartAccount?.toLowerCase(),
  );

  const escrowRequests = requestedPaths.filter((p) => p.startsWith("/v1/escrow"));
  check("file restore issued NO request to any /v1/escrow* endpoint", escrowRequests.length === 0);
} catch (e) {
  out(`EXCEPTION: ${e.message}`);
  failed = true;
  try {
    // Never capture /bootstrap: its screens show or ask for the recovery phrase.
    if (!new URL(page.url()).pathname.startsWith("/bootstrap")) await page.screenshot({ path: "e2e/shot-escrow-file-roundtrip-failure.png" });
  } catch {}
}

await browser.close();
out(failed ? "RESULT: FAIL" : "RESULT: PASS");
process.exit(failed ? 1 : 0);
