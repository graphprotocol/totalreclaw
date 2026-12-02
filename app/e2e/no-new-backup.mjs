/**
 * E2E: the app creates no phrase backup. Bootstrap with a passkey that lacks
 * PRF -> "Try a different passkey" retries with the SAME phrase -> vault works,
 * no /v1/escrow* write was issued, and the written phrase reopens it.
 * Against STAGING. Run: dev server on :5173 (VITE_SERVER_URL=staging), then
 * `node e2e/no-new-backup.mjs`.
 *
 * L3 phrase-safety: reads the phrase from the DOM only to pass the 4-word
 * check. Never logged.
 */
import { chromium } from "@playwright/test";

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

// Track every request path hit during the run — the core assertion of this
// script is what's ABSENT from this list.
const requestedPaths = [];
page.on("request", (req) => {
  try {
    requestedPaths.push(`${req.method()} ${new URL(req.url()).pathname}`);
  } catch {
    /* ignore */
  }
});

const cdp = await context.newCDPSession(page);
await cdp.send("WebAuthn.enable");
const addAuthenticator = (hasPrf) =>
  cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      hasPrf,
      automaticPresenceSimulation: true,
      isUserVerified: true,
    },
  });
const { authenticatorId: noPrf } = await addAuthenticator(false);

try {
  await page.goto(`${BASE}/bootstrap`, { waitUntil: "domcontentloaded" });
  await page.getByText("Create a new vault", { exact: true }).waitFor({ timeout: 15000 });
  await page.getByText("Create a new vault", { exact: true }).click();
  await page.getByText("Write this down").waitFor({ timeout: 10000 });

  const words = await page.$$eval("ol li", (lis) =>
    lis.map((li) => li.querySelectorAll("span")[1]?.textContent?.trim() ?? ""),
  );
  await page.getByText("I’ve written it down").click();
  await page.getByText("Confirm your recovery phrase").waitFor({ timeout: 10000 });
  const labels = await page.$$("label");
  check("four words are asked for", labels.length === 4);
  check("the phrase is not on screen during the check", (await page.locator("ol li").count()) === 0);
  const first = await page.locator("label span").allTextContents();
  await page.locator("input").first().focus();
  await page.evaluate((t) => {
    const d = new DataTransfer();
    d.setData("text", t);
    document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true }));
  }, words.join(" "));
  check("pasting the whole phrase fills nothing", await page.$$eval("input", (els) => els.every((e) => e.value === "")));
  check("and says so", await page.getByText("Each box takes one word.", { exact: false }).isVisible());
  await page.getByRole("button", { name: "Show the phrase again" }).click();
  await page.getByText("I’ve written it down").click();
  check("new positions after a return", (await page.locator("label span").allTextContents()).join() !== first.join());
  for (const label of await page.$$("label")) {
    const span = await label.$("span");
    const txt = (await span?.textContent()) ?? "";
    const m = txt.match(/#(\d+)/);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    const input = await label.$("input");
    await input?.fill(words[n - 1]);
  }
  await page.getByRole("button", { name: "Continue" }).click();

  // PRF missing at enrolment: recoverable, with the phrase kept.
  await page.getByRole("button", { name: "Try a different passkey" }).waitFor({ timeout: 30000 });
  check("a passkey without PRF reaches the retry screen", true);
  await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: noPrf });
  // Then a refused prompt: also recoverable, still the same phrase.
  const { authenticatorId: refusing } = await addAuthenticator(true);
  await cdp.send("WebAuthn.setUserVerified", { authenticatorId: refusing, isUserVerified: false });
  await page.getByRole("button", { name: "Try a different passkey" }).click();
  await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 90000 });
  check("a refused passkey prompt reaches the retry screen", true);
  // Swap it: the virtual authenticator keeps refusing after a failed verification.
  await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: refusing });
  await addAuthenticator(true);
  await page.getByRole("button", { name: "Try again" }).click();
  await page.waitForURL("**/memory", { timeout: 30000 });
  check("retry with the kept phrase lands on a working vault", page.url().endsWith("/memory"));

  check("no /v1/escrow request of any kind", !requestedPaths.some((p) => p.includes("/v1/escrow")));

  await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
  await page.getByText("We can’t recover your vault.", { exact: false }).waitFor({ timeout: 10000 });
  check("Settings offers no way to make one", (await page.getByRole("button", { name: /back ?up/i }).count()) === 0);
  check("Settings says we can't recover the vault", (await page.getByText("We can’t recover your vault.", { exact: false }).count()) > 0);

  // Phrase recovery on a wiped device opens the SAME vault.
  const account = await page.evaluate(() => JSON.parse(sessionStorage.getItem("totalreclaw-spa:session:v1")).walletAddress);
  await page.evaluate(() => new Promise((res) => {
    localStorage.clear();
    sessionStorage.clear();
    const del = indexedDB.deleteDatabase("keyval-store");
    del.onsuccess = del.onerror = del.onblocked = () => res();
  }));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForURL("**/unlock", { timeout: 15000 });
  await page.getByText("I already have one", { exact: true }).click();
  await page.getByPlaceholder("twelve words separated by spaces").fill(words.join(" "));
  await page.getByRole("button", { name: "Restore & enrol passkey" }).click();
  await page.waitForURL("**/memory", { timeout: 30000 });
  const again = await page.evaluate(() => JSON.parse(sessionStorage.getItem("totalreclaw-spa:session:v1")).walletAddress);
  check("the written phrase reopens the same Smart Account", again === account);
  check("still no /v1/escrow request", !requestedPaths.some((p) => p.includes("/v1/escrow")));

  // One vault per device: a locked device can't reach /bootstrap, refuses another
  // vault's phrase, and can be freed from the unlock page.
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${BASE}/bootstrap`, { waitUntil: "domcontentloaded" });
  await page.getByText("Unlock with passkey", { exact: true }).waitFor({ timeout: 15000 });
  check("/bootstrap on a locked device shows unlock", new URL(page.url()).pathname === "/unlock");
  await page.getByText("Use recovery phrase instead", { exact: true }).click();
  // Public BIP-39 test vector, not anyone's vault.
  await page.getByPlaceholder("twelve words separated by spaces").fill("legal winner thank year wave sausage worth useful legal winner thank yellow");
  await page.getByRole("button", { name: "Restore & enrol passkey" }).click();
  await page.getByText("This device already has a different vault.", { exact: false }).waitFor({ timeout: 20000 });
  check("another vault's phrase is refused", true);
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Forget this device" }).click();
  await page.getByText("Everything this app stored in this browser is gone.").waitFor({ timeout: 10000 });
  await page.getByText("Create a vault", { exact: true }).waitFor({ timeout: 10000 });
  check("Forget this device frees a locked device", true);
} catch (e) {
  out(`EXCEPTION: ${e.message}`);
  failed = true;
  try {
    // Never capture /bootstrap: its screens show or ask for the recovery phrase.
    if (!new URL(page.url()).pathname.startsWith("/bootstrap")) await page.screenshot({ path: "e2e/shot-no-new-backup-failure.png" });
  } catch {}
}

await browser.close();
out(failed ? "RESULT: FAIL" : "RESULT: PASS");
process.exit(failed ? 1 : 0);
