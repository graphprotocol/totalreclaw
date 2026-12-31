/** Shared harness: one fresh account, the built server over stdio, STAGING only. */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MCP_ROOT = path.resolve(HERE, '..', '..', '..');
const PRELOAD = path.join(HERE, 'preload.cjs');
const STAGING_URL = 'https://api-staging.totalreclaw.xyz';
const STAGING_V2_DATA_EDGE = '0xd3dce61edbcfc76c781a617bed722bbdc23a57c6';
const require = createRequire(import.meta.url);
require(PRELOAD);
delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;
delete process.env.TOTALRECLAW_SUBGRAPH_URL;
delete process.env.TOTALRECLAW_RECOVERY_PHRASE;
const dist = (p) => require(path.join(MCP_ROOT, 'dist', p));
const { deriveKeys, decrypt } = dist('subgraph/crypto.js');
const { deriveSmartAccountAddress } = dist('smart-account-address.js');
const { readActiveRowsPage } = dist('subgraph/search.js');
const { toPayloadId } = dist('subgraph/fact-ids.js');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(fn, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
    await sleep(5_000);
  }
}

let passed = 0;
let failed = 0;
export const check = (area, name, ok, detail) => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name}${ok || detail === undefined ? '' : ` -- ${JSON.stringify(detail).slice(0, 900)}`}`);
  return ok;
};

export async function run(areas) {
  const phrase = generateMnemonic(wordlist, 128);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mcp-rc-'));
  const opLog = path.join(tmp, 'ops.jsonl');
  let stderr = '';
  let code = 1;
  try {
    const keys = deriveKeys(phrase);
    const authKeyHex = Buffer.from(keys.authKey).toString('hex');
    const owner = (await deriveSmartAccountAddress(phrase)).toLowerCase();
    await dist('subgraph/embedding.js').generateEmbedding('warm up');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--require', PRELOAD, path.join(MCP_ROOT, 'dist', 'index.js')],
      env: {
        HOME: tmp, TMPDIR: tmp,
        TOTALRECLAW_SERVER_URL: STAGING_URL,
        TOTALRECLAW_STATE_DIR: path.join(tmp, 'state'),
        TOTALRECLAW_CREDENTIALS_PATH: path.join(tmp, 'credentials.json'),
        TOTALRECLAW_CACHE_PATH: path.join(tmp, 'cache'),
        TOTALRECLAW_RECOVERY_PHRASE: phrase,
        TR_OPLOG: opLog,
      },
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (d) => { stderr += d; });
    const client = new Client({ name: 'totalreclaw-rc-staging', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
    await client.connect(transport, { timeout: 180_000 });
    const billing = await (await fetch(`${STAGING_URL}/v1/billing/status?wallet_address=${owner}`, {
      headers: { Authorization: `Bearer ${authKeyHex}`, 'X-TotalReclaw-Client': 'mcp-server:rc-staging' },
    })).json();
    if (billing.chain_id !== 100 || String(billing.data_edge_address).toLowerCase() !== STAGING_V2_DATA_EDGE) {
      check('preflight', 'staging billing: chain 100 and the staging V2 DataEdge', false, billing);
      return 2;
    }
    const registerFailed = /regist\w*[^\n]*(fail|429|rate)/i.test(stderr);
    console.log(`account ${owner} (throwaway); register ${registerFailed ? 'FAILED' : 'ok'}; areas ${areas.map((a) => a.name).join(' ')}`);

    const ctx = {
      owner,
      stderr: () => stderr,
      async call(name, args) {
        const res = await client.callTool({ name, arguments: args }, { timeout: 600_000 });
        const text = res.content.find((c) => c.type === 'text')?.text;
        try { return JSON.parse(text); } catch { return { raw: String(text).slice(0, 600), isError: res.isError }; }
      },
      /** Every active row of the vault, decrypted. */
      async vault() {
        const rows = [];
        let after = null;
        let unreadable = 0;
        for (;;) {
          const page = await readActiveRowsPage(owner, after, 1000, STAGING_URL, authKeyHex);
          for (const r of page) {
            const hex = r.encryptedBlob.replace(/^0x/, '');
            if (hex.length === 0 || /^0+$/.test(hex)) continue;
            try {
              const blob = decrypt(Buffer.from(hex, 'hex').toString('base64'), keys.encryptionKey);
              rows.push({ id: toPayloadId(owner, r.id), blob, obj: JSON.parse(blob) });
            } catch { unreadable++; }
          }
          if (page.length < 1000) break;
          after = page[page.length - 1].id;
        }
        return { rows, unreadable };
      },
    };
    const ops = () => (fs.existsSync(opLog)
      ? fs.readFileSync(opLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : []);
    for (const area of areas) {
      const before = ops().length;
      try {
        await area.default(ctx);
      } catch (err) {
        check(area.name, 'ran to the end', false, err instanceof Error ? err.message.split('\n')[0] : 'error');
      }
      for (const o of ops().slice(before)) console.log(`op [${area.name}] ${o.op ?? `${o.method}: ${o.error ?? 'reverted'}`}`);
    }
    await client.close();
    code = failed === 0 ? 0 : 1;
  } catch (err) {
    check('run', 'harness', false, err instanceof Error ? err.message.split('\n')[0] : 'error');
  } finally {
    const words = phrase.split(' ');
    const re = new RegExp(words.slice(0, -2).map((w, i) => `${w}[^a-z]+${words[i + 1]}[^a-z]+${words[i + 2]}`).join('|'), 'i');
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : e.isFile() && re.test(fs.readFileSync(path.join(d, e.name), 'latin1')) ? [e.name] : []);
    const hits = walk(tmp);
    check('end', 'no file and no log line holds the phrase', hits.length === 0 && !re.test(stderr), hits);
    console.log(`AA20 / "not deployed" lines in the server log: ${(stderr.match(/AA20|not deployed/gi) ?? []).length}`);
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`${passed} passed, ${failed} failed`);
  }
  return failed === 0 ? code : 1;
}
