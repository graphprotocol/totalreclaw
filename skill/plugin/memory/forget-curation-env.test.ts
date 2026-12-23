/**
 * Environment of forget-curation-unit.test.ts: a temporary home, a fake relay
 * address and the public test phrase. Import it before any plugin module.
 * Named `.test.ts` so that it stays out of the build and the package.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'curation-'));
export const PHRASE = 'test test test test test test test test test test test junk'; // public test vector
process.env.HOME = TMP;
process.env.TOTALRECLAW_SERVER_URL = 'http://relay.test';
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(TMP, 'credentials.json');
fs.writeFileSync(process.env.TOTALRECLAW_CREDENTIALS_PATH, JSON.stringify({ mnemonic: PHRASE, userId: 'u' }));
