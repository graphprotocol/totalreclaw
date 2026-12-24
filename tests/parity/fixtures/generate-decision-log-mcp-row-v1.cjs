/**
 * Writes decision-log-mcp-row-v1.json (#1020): one row as the MCP server writes
 * it, for the clients that only have to read it. Run after `npm run build` in
 * mcp/:
 *
 *     node tests/parity/fixtures/generate-decision-log-mcp-row-v1.cjs
 *
 * The ciphertext changes on each run (random nonce).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..', '..', '..');
const { key_hex, claim_json } = require('./decision-log-v1.json');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mcp-row-'));
process.env.TOTALRECLAW_STATE_DIR = dir;
const { appendDecisionLog } = require(path.join(root, 'mcp', 'dist', 'contradiction-sync.js'));

appendDecisionLog(
  {
    ts: 1777000000,
    entity_id: 'e',
    new_claim_id: 'w',
    existing_claim_id: 'l',
    similarity: 0.5,
    action: 'supersede_existing',
    mode: 'active',
    loser_claim_json: claim_json,
  },
  Buffer.from(key_hex, 'hex'),
);
const line = fs.readFileSync(path.join(dir, 'decisions.jsonl'), 'utf-8').trimEnd();
fs.rmSync(dir, { recursive: true, force: true });
fs.writeFileSync(path.join(__dirname, 'decision-log-mcp-row-v1.json'), `${JSON.stringify({ line }, null, 2)}\n`);
