/**
 * Writes forget-ledger-node.sealed with the module of the Node clients (#1075).
 *
 * The public BIP-39 test phrase. Run after `npm run build` in mcp/:
 *     node tests/parity/fixtures/generate-forget-ledger-node.cjs
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mcp = path.join(__dirname, '..', '..', '..', 'mcp');
const core = require(require.resolve('@totalreclaw/core', { paths: [mcp] }));
const { deriveKeys } = require(path.join(mcp, 'dist', 'subgraph', 'crypto.js'));
const { SharedForgottenList } = require(path.join(mcp, 'dist', 'forget', 'ledger.js'));

const PHRASE = `${'abandon '.repeat(11)}about`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
const list = new SharedForgottenList(dir, core.deriveEoa(PHRASE).address, deriveKeys(PHRASE).encryptionKey, () => core);
list.add({ id: 'node-0', text: 'User wants to get a scuba diving certification', embedding: [0.25, -0.5, 1.0] });
list.add({ id: 'node-1', text: 'O utilizador vive em Lisb\u00f4a \u{1F40B}' });
const [name] = fs.readdirSync(dir).filter((f) => f.endsWith('.sealed'));
fs.copyFileSync(path.join(dir, name), path.join(__dirname, 'forget-ledger-node.sealed'));
console.log(name);
