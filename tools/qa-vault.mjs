/**
 * QA driver for the vault SPA — flow-adaptive.
 *
 * The SPA has gone through several entry-flow generations. Production and PR
 * previews can therefore present ANY of them. This driver detects which one
 * the app lands on at runtime and drives it accordingly:
 *
 *   - LEGACY (phrase-entry): the original pre-#329 flow. Paste-and-derive form
 *     with `input[placeholder="word 1"]`, submit, land on /vault. UNCHANGED.
 *   - BOOTSTRAP (#329 "Keeper"): app routes to /bootstrap and shows the choose
 *     screen ("Create a new vault" / "I have a recovery phrase"). We attach a
 *     CDP WebAuthn virtual authenticator (mirroring the config in the SPA's own
 *     E2E, app/e2e/bootstrap-unlock.mjs — ctap2/internal/PRF) and drive the
 *     "I have a recovery phrase" → restore flow. Builds from #588 until the
 *     phrase backups were removed (2026-12) show a backup offer after the import;
 *     the driver declines it ("Not now").
 *   - UNLOCK: a device with no local vault record routes to /unlock: front door
 *     ("Create a vault" / "I already have one"), then phrase entry. Builds from
 *     #588 until 2026-12 show a four-way ladder before phrase entry. A device
 *     with a cached record shows "Unlock with passkey" / "Use recovery phrase
 *     instead". One driver function covers all of them. This is the
 *     REAL production entry point today: a fresh Playwright context always has
 *     no local vault record, so this is the path exercised on every QA run.
 *
 * All three converge on the SAME downstream invariants: reached the vault, the
 * memory surface rendered, no console/page/network errors. `reachedVault` in
 * the report is true for BOTH /vault (legacy) and /memory (bootstrap/unlock) so
 * the internal workflow's gate is unchanged.
 *
 * The phrase NEVER leaves this process: it's pulled from the keychain via
 * `security` (or QA_RECOVERY_PHRASE in CI), held in process memory only, typed
 * into the page via Playwright, and never logged. stdout / stderr are safe to
 * surface back to the operator.
 *
 * Usage:
 *   node tools/qa-vault.mjs <url> [--headed]
 *
 * Examples:
 *   node tools/qa-vault.mjs http://localhost:5173
 *   node tools/qa-vault.mjs https://pr-329.totalreclaw-app.pages.dev --headed
 *
 * Prereqs:
 *   security add-generic-password -a totalreclaw -s totalreclaw-qa-phrase -U -w
 *   (run this once in Terminal; -w with no value reads the phrase via prompt)
 */
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const TARGET_URL = process.argv[2];
const HEADED = process.argv.includes("--headed");
const KEYCHAIN_SERVICE = process.env.QA_PHRASE_SERVICE || "totalreclaw-qa-phrase";
const KEYCHAIN_ACCOUNT = process.env.QA_PHRASE_ACCOUNT || "totalreclaw";
const REPORT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "qa-output");

if (!TARGET_URL) {
  console.error("usage: node tools/qa-vault.mjs <url> [--headed]");
  process.exit(2);
}

function loadPhrase() {
  // CI / non-macOS path: env var wins if present. Set as a GH Actions
  // secret and exported into the workflow step that invokes this driver.
  const fromEnv = (process.env.QA_RECOVERY_PHRASE || "").trim();
  if (fromEnv) return fromEnv;

  // Local dev path: macOS keychain (`security add-generic-password ...`).
  try {
    return execFileSync(
      "security",
      [
        "find-generic-password",
        "-a", KEYCHAIN_ACCOUNT,
        "-s", KEYCHAIN_SERVICE,
        "-w",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    ).toString().trim();
  } catch {
    console.error(
      `\n[qa] no phrase available.\n` +
      `[qa]   - local: security add-generic-password -a ${KEYCHAIN_ACCOUNT} -s ${KEYCHAIN_SERVICE} -U -w\n` +
      `[qa]   - CI:    export QA_RECOVERY_PHRASE='<phrase>'\n`,
    );
    process.exit(3);
  }
}

function redactPhrase(text, phrase) {
  if (!text || !phrase) return text;
  // Redact full phrase and any 3+-word contiguous slice.
  let out = text.replaceAll(phrase, "[REDACTED_PHRASE]");
  const words = phrase.split(/\s+/);
  for (let i = 0; i <= words.length - 3; i++) {
    const slice = words.slice(i, i + 3).join(" ");
    out = out.replaceAll(slice, "[REDACTED_PHRASE_SLICE]");
  }
  return out;
}

/**
 * Attach a CDP WebAuthn virtual authenticator so the passkey flow can enrol /
 * assert credentials headlessly. Config mirrors the SPA's own E2E
 * (app/e2e/bootstrap-unlock.mjs) EXACTLY, including hasPrf — PRF-wrap is the
 * crux of the Keeper flow, so the authenticator must advertise it.
 * Returns the authenticatorId (informational; never contains secret material).
 */
async function attachVirtualAuthenticator(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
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
  return authenticatorId;
}

/**
 * Decide which surface the app rendered. URL is the fastest, most reliable
 * signal (App.tsx routes a fresh/no-record device to /unlock since #588, and
 * /bootstrap is now only reached explicitly); text markers are the fallback
 * for a slow client-side route resolution. The two flows' phrase-entry
 * button copy is deliberately distinct ("I have a recovery phrase" on
 * /bootstrap's choose screen vs "Use recovery phrase instead" on /unlock's
 * ladder) so the fallback race can't cross-match.
 * Returns "legacy" | "bootstrap" | "unlock" | "unknown".
 */
async function detectSurface(page) {
  const url = page.url();
  if (/\/bootstrap(\b|\/|$)/.test(url)) return "bootstrap";
  if (/\/unlock(\b|\/|$)/.test(url)) return "unlock";

  try {
    const marker = await Promise.race([
      page
        .waitForSelector('input[placeholder="word 1"]', { timeout: 12000 })
        .then(() => "legacy"),
      // #329 bootstrap choose-screen.
      page
        .waitForSelector('text=I have a recovery phrase', { timeout: 12000 })
        .then(() => "bootstrap"),
      // /unlock: the ladder (locked device, or a build from #588 to 2026-12).
      page
        .waitForSelector(
          'text=Use recovery phrase instead, text=Recover with passkey',
          { timeout: 12000 },
        )
        .then(() => "unlock"),
    ]);
    return marker;
  } catch {
    // Neither marker within the window — re-check URL in case a late redirect
    // moved us onto a known route.
    const url2 = page.url();
    if (/\/bootstrap(\b|\/|$)/.test(url2)) return "bootstrap";
    if (/\/unlock(\b|\/|$)/.test(url2)) return "unlock";
    return "unknown";
  }
}

/**
 * LEGACY path: the current production flow. Paste phrase into word-1 (handler
 * splits to all 12), submit, wait for /vault or a visible error. Unchanged
 * from the pre-#329 driver.
 */
async function driveLegacy(page, phrase) {
  await page.fill('input[placeholder="word 1"]', phrase);
  await page.click('button[type="submit"]');
  try {
    await Promise.race([
      page.waitForURL(/\/vault/, { timeout: 20000 }),
      page.waitForSelector("text=Failed to fetch", { timeout: 20000 }),
      page.waitForSelector("text=API ", { timeout: 20000 }),
      page.waitForSelector("text=Invalid", { timeout: 20000 }),
    ]);
  } catch {
    /* timeout — capture whatever state the page is in */
  }
}

/**
 * Shared tail: wait for the SPA to land on the vault (or show a visible
 * error) after a restore/unlock action fires. Used by every driving path.
 */
async function waitForVaultOrError(page) {
  // doBootstrap / unlockWithPhrase: derive keys → relay (/v1/smart-account,
  // /v1/register) → enrol passkey (virtual authenticator) → wrap → navigate
  // /memory (or /vault, redirected to /memory by the router). Also watch for
  // a visible error so we don't hang the full window.
  try {
    await Promise.race([
      page.waitForURL(/\/(memory|vault)(\b|\/|$)/, { timeout: 30000 }),
      page.waitForSelector("text=Failed to fetch", { timeout: 30000 }),
      page.waitForSelector("text=couldn’t", { timeout: 30000 }),
      page.waitForSelector("text=Invalid", { timeout: 30000 }),
    ]);
  } catch {
    /* timeout — capture whatever state the page is in */
  }
}

/**
 * Builds from #588 until the phrase backups were removed (2026-12) offer a
 * backup on the /bootstrap restore path. QA must not create one, so this
 * declines it when the step appears. Current builds never show it.
 */
async function declineEscrowConsentIfPresent(page) {
  const notNow = page.getByRole("button", { name: "Not now" });
  try {
    await notNow.waitFor({ timeout: 4000 });
  } catch {
    return; // step never appeared on this path — nothing to decline
  }
  await notNow.click();
}

/**
 * BOOTSTRAP path (#329, still reachable via /bootstrap deep links or older
 * preview builds): drive the Keeper choose-screen restore-from-phrase flow.
 * This derives keys from the SAME known QA phrase, so it lands on the real
 * vault with real memories (equivalent to the legacy flow), while exercising
 * passkey enrolment via the virtual authenticator.
 *
 * Requires attachVirtualAuthenticator() to have run first.
 *
 * The phrase is typed into the restore textarea and never logged. We do NOT
 * use the "Create a new vault" branch: it would mint a throwaway vault +
 * phrase each run and land on an empty vault, which can't assert real
 * memories render.
 */
async function driveBootstrap(page, phrase) {
  // Choose screen → "I have a recovery phrase" (restore). Wait for the choose
  // screen to settle (PRF gate resolves "checking" → "choose").
  await page
    .getByText("I have a recovery phrase", { exact: false })
    .waitFor({ timeout: 15000 });
  await page.getByText("I have a recovery phrase", { exact: false }).click();

  // Restore screen: paste phrase into the textarea, click Restore vault.
  await page.waitForSelector(
    'textarea[placeholder="twelve words separated by spaces"]',
    { timeout: 10000 },
  );
  await page.fill(
    'textarea[placeholder="twelve words separated by spaces"]',
    phrase,
  );
  await page.getByRole("button", { name: "Restore vault" }).click();

  // Older builds only: decline the backup offer.
  await declineEscrowConsentIfPresent(page);

  await waitForVaultOrError(page);
}

/**
 * UNLOCK path: the real production entry point. App.tsx routes any device with
 * no local vault record to /unlock. Current builds go from "I already have one"
 * to phrase entry; builds from #588 to 2026-12 show a four-way ladder first. A
 * device WITH a record shows "Use recovery phrase instead". One function drives
 * all of them.
 *
 * We deliberately never create a vault here: it would be empty, with no real
 * memories to assert against. The known QA phrase is the one branch that both
 * authenticates AND lands on real data.
 *
 * #724 ("vault front door", deployed 2026-11-03) inserts NoVaultFrontDoor
 * BEFORE the ladder on a fresh device: "Create a vault" / "I already have
 * one". After "I already have one" comes phrase entry (or the ladder, see above).
 * A device WITH a cached vault record still skips straight to the ladder,
 * so we accept either order (race the two locators).
 */
async function driveUnlock(page, phrase) {
  const frontDoor = page.getByText("I already have one", { exact: false });
  const ladder = page.getByText("Use recovery phrase instead", { exact: false });
  // Front door first on fresh devices; ladder directly on cached-vault devices.
  await Promise.race([
    frontDoor.waitFor({ timeout: 15000 }),
    ladder.waitFor({ timeout: 15000 }),
  ]).catch(() => ladder.waitFor({ timeout: 15000 })); // neither → surface the ladder timeout
  if (await frontDoor.isVisible().catch(() => false)) {
    await frontDoor.click();
  }
  // Since the phrase backups were removed, "I already have one" opens phrase
  // entry directly; a locked vault (and older builds) show the ladder first.
  const entry = page.locator('textarea[placeholder="twelve words separated by spaces"]');
  await Promise.race([entry.waitFor({ timeout: 15000 }), ladder.waitFor({ timeout: 15000 })]).catch(() =>
    ladder.waitFor({ timeout: 15000 }),
  );
  if (!(await entry.isVisible().catch(() => false))) await ladder.click();

  await page.waitForSelector(
    'textarea[placeholder="twelve words separated by spaces"]',
    { timeout: 10000 },
  );
  await page.fill(
    'textarea[placeholder="twelve words separated by spaces"]',
    phrase,
  );
  await page.getByRole("button", { name: "Restore & enrol passkey" }).click();

  // Not expected on this path; harmless if absent.
  await declineEscrowConsentIfPresent(page);

  await waitForVaultOrError(page);
}

async function run() {
  mkdirSync(REPORT_DIR, { recursive: true });
  const phrase = loadPhrase();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  const browser = await chromium.launch({ headless: !HEADED });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();

  const consoleEvents = [];
  const pageErrors = [];
  const networkEvents = [];
  const networkFailures = [];

  page.on("console", (msg) => {
    consoleEvents.push({
      type: msg.type(),
      text: redactPhrase(msg.text(), phrase),
    });
  });
  page.on("pageerror", (err) => {
    pageErrors.push({ message: redactPhrase(err.message, phrase), stack: redactPhrase(err.stack || "", phrase) });
  });
  page.on("requestfailed", (req) => {
    networkFailures.push({
      url: req.url(),
      method: req.method(),
      failure: req.failure()?.errorText,
    });
  });
  page.on("response", async (res) => {
    const url = res.url();
    if (!/totalreclaw\.xyz|localhost:5173|pages\.dev/.test(url)) return;
    if (url.includes(".vite/deps") || url.includes("/@react-refresh") || url.endsWith(".js") || url.endsWith(".css")) {
      return; // ignore static assets, focus on API + page nav
    }
    let body = null;
    try {
      const ct = res.headers()["content-type"] || "";
      if (ct.includes("json") || ct.includes("text")) {
        const t = await res.text();
        body = redactPhrase(t.slice(0, 2000), phrase);
      }
    } catch { /* response body unavailable */ }
    networkEvents.push({
      url,
      method: res.request().method(),
      status: res.status(),
      body,
    });
  });

  // Attach the WebAuthn virtual authenticator BEFORE navigation so a passkey
  // build can enrol during bootstrap/restore. Harmless for the legacy flow
  // (no WebAuthn calls are made there). authenticatorId is informational only.
  let virtualAuthenticatorId = null;
  try {
    virtualAuthenticatorId = await attachVirtualAuthenticator(ctx, page);
  } catch (err) {
    // Non-fatal: the legacy flow doesn't need it. Record so a passkey failure
    // downstream is explicable.
    pageErrors.push({ message: `virtual authenticator setup failed: ${redactPhrase(err.message, phrase)}`, stack: "" });
  }

  let navError = null;
  try {
    await page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
  } catch (err) {
    navError = err.message;
  }

  // Detect which surface rendered, then drive it.
  const surface = await detectSurface(page);
  const formReady = surface === "legacy" || surface === "bootstrap" || surface === "unlock";

  if (surface === "legacy") {
    await driveLegacy(page, phrase);
  } else if (surface === "bootstrap") {
    await driveBootstrap(page, phrase);
  } else if (surface === "unlock") {
    await driveUnlock(page, phrase);
  }

  // Give a beat for React Query / paginated subgraph calls to settle.
  await page.waitForTimeout(2000);

  const finalUrl = page.url();
  const visibleError = await page
    .locator("p.text-red-600, [role='alert'], p.text-clay-deep")
    .first()
    .textContent()
    .catch(() => null);

  const screenshotPath = path.join(REPORT_DIR, `screenshot-${stamp}.png`);
  await page.screenshot({ path: screenshotPath, fullPage: true });

  await browser.close();

  // All surfaces converge on a vault view: legacy → /vault, bootstrap/unlock →
  // /memory. Treat any as "reached the vault" so the internal workflow's gate
  // is surface-agnostic.
  const reachedVault = /\/(vault|memory)(\b|\/|$)/.test(finalUrl);

  const report = {
    target: TARGET_URL,
    stamp,
    surface,
    navError,
    formReady,
    finalUrl,
    reachedVault,
    visibleError: redactPhrase(visibleError, phrase),
    pageErrors,
    consoleErrors: consoleEvents.filter((e) => e.type === "error"),
    consoleWarnings: consoleEvents.filter((e) => e.type === "warning"),
    networkFailures,
    networkEvents,
    screenshotPath,
  };

  const reportPath = path.join(REPORT_DIR, `report-${stamp}.json`);
  writeFileSync(reportPath, JSON.stringify(report, null, 2));

  // Compact stdout summary so the operator sees the headline without grepping.
  // NOTE: the internal qa-autopilot workflow jq-parses these keys —
  // reachedVault, pageErrorCount, consoleErrorCount, networkFailureCount,
  // visibleError. Keep them; new fields (surface) are additive.
  const summary = {
    target: report.target,
    surface: report.surface,
    reachedVault: report.reachedVault,
    finalUrl: report.finalUrl,
    visibleError: report.visibleError,
    pageErrorCount: report.pageErrors.length,
    consoleErrorCount: report.consoleErrors.length,
    networkFailureCount: report.networkFailures.length,
    fullReport: reportPath,
    screenshot: report.screenshotPath,
  };
  console.log(JSON.stringify(summary, null, 2));

  // Non-zero exit when CI should fail / open an issue.
  const failed =
    !!report.navError ||
    !report.formReady ||
    !report.reachedVault ||
    !!report.visibleError ||
    report.pageErrors.length > 0 ||
    report.consoleErrors.length > 0 ||
    report.networkFailures.length > 0;
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error("[qa] uncaught:", err.message);
  process.exit(1);
});
