/**
 * Test helper: seal a backup for the vault that is unlocked in `page`, the way
 * the app did before it stopped creating backups. Keeps restore covered for
 * users who already have one. Needs the Vite dev server (imports app source).
 */
export async function sealBackup(page, words, { relay }) {
  return page.evaluate(
    async ({ phrase, relay }) => {
      const { getPrfSecret } = await import("/src/lib/auth/passkey.ts");
      const { sealEscrow, sealedEscrowToFile } = await import("/src/lib/auth/escrow.ts");
      const { prfSecret } = await getPrfSecret();
      const sealed = sealEscrow(phrase, prfSecret);
      prfSecret.fill(0);
      if (!relay) return sealedEscrowToFile(sealed);
      const s = JSON.parse(sessionStorage.getItem("totalreclaw-spa:session:v1"));
      const res = await fetch(`${relay}/v1/escrow`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${s.authKeyHex}`,
          "X-Wallet-Address": s.walletAddress,
          "X-TotalReclaw-Client": "ts-spa-vault",
        },
        body: JSON.stringify({
          lookup_hash: sealed.lookupHashHex,
          ciphertext: sealed.ciphertextHex,
          nonce: sealed.nonceHex,
          aad_version: 1,
          label: "Passkey backup",
        }),
      });
      if (!res.ok) throw new Error(`seed backup: ${res.status}`);
      return null;
    },
    { phrase: words.join(" "), relay },
  );
}

/** Staging only. The relay refuses new backups once its follow-up lands; seed differently then. */
export const STAGING_RELAY = "https://api-staging.totalreclaw.xyz";
