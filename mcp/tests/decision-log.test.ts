/**
 * The local decision log holds no readable memory text (#1020).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { removeDecisionRows, sealDecisionLog } from '../src/decision-log';
import { findLoserClaimInDecisionLog } from '../src/decision-log-reader';
import { appendDecisionLog, type DecisionLogEntry } from '../src/contradiction-sync';
import { decrypt } from '../src/subgraph/crypto';

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const open = (enc: string): string => decrypt(enc, KEY);
const OWNER = '0x1234567890abcdef1234567890abcdef12345678';
const CLAIM = JSON.stringify({ t: 'MARKER the old memory', c: 'pref' });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mcp-decision-log-'));
const file = path.join(dir, 'decisions.jsonl');
process.env.TOTALRECLAW_STATE_DIR = dir;
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.TOTALRECLAW_STATE_DIR;
});
beforeEach(() => {
  for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
});

function entry(loser: string, winner: string, text?: string): DecisionLogEntry {
  return {
    ts: 1_777_000_000,
    entity_id: 'e',
    new_claim_id: winner,
    existing_claim_id: loser,
    similarity: 0.5,
    action: 'supersede_existing',
    mode: 'active',
    ...(text ? { loser_claim_json: text } : {}),
  };
}
const plain = (loser: string, winner: string): string => `${JSON.stringify(entry(loser, winner, CLAIM))}\n`;
const read = (): string => fs.readFileSync(file, 'utf-8');
const rows = (): any[] => read().split('\n').filter(Boolean).map((l) => JSON.parse(l));

describe('writing', () => {
  it('stores the text only encrypted, in a 0600 file', () => {
    appendDecisionLog(entry('old', 'new', CLAIM), KEY);

    expect(read()).not.toContain('MARKER');
    expect(read()).not.toContain('loser_claim_json');
    expect(open(rows()[0].loser_claim_enc)).toBe(CLAIM);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('leaves the text out without a key', () => {
    appendDecisionLog(entry('old', 'new', CLAIM));

    expect(read()).not.toContain('MARKER');
    expect(rows()[0]).not.toHaveProperty('loser_claim_enc');
    expect(rows()[0].existing_claim_id).toBe('old');
  });

  it('encrypts the rows an older client added', () => {
    fs.writeFileSync(file, plain('a', 'b'));

    appendDecisionLog(entry('c', 'd'), KEY);

    expect(read()).not.toContain('MARKER');
    expect(open(rows()[0].loser_claim_enc)).toBe(CLAIM);
  });
});

describe('sealDecisionLog', () => {
  it('rewrites old rows once and keeps the others', () => {
    const other = '{"something":"else"}';
    fs.writeFileSync(file, `${plain('a', 'b')}${other}\n`, { mode: 0o644 });

    sealDecisionLog(KEY);

    expect(read()).not.toContain('MARKER');
    expect(open(rows()[0].loser_claim_enc)).toBe(CLAIM);
    expect(read().split('\n')[1]).toBe(other);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['decisions.jsonl']);

    const before = fs.statSync(file).ino;
    sealDecisionLog(KEY);
    expect(fs.statSync(file).ino).toBe(before);
  });

  it('drops a torn row that may hold text', () => {
    fs.writeFileSync(file, `{"action":"supersede_existing","loser_claim_json":"MARK\n`);

    sealDecisionLog(KEY);

    expect(read()).not.toContain('MARK');
  });

  it('does nothing without a file', () => {
    sealDecisionLog(KEY);

    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('pin recovery', () => {
  it('reads an encrypted row', () => {
    appendDecisionLog(entry('old', 'new', CLAIM), KEY);

    expect(findLoserClaimInDecisionLog('old', OWNER, open)).toBe(CLAIM);
  });

  it('still reads a row an older client wrote', () => {
    fs.writeFileSync(file, plain('old', 'new'));

    expect(findLoserClaimInDecisionLog('old', OWNER, open)).toBe(CLAIM);
  });

  it('gives nothing for a row of another key', () => {
    appendDecisionLog(entry('old', 'new', CLAIM), OTHER_KEY);

    expect(findLoserClaimInDecisionLog('old', OWNER, open)).toBeNull();
  });
});

describe('removeDecisionRows', () => {
  const vector = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', '..', 'tests', 'parity', 'fixtures', 'decision-log-v1.json'), 'utf-8'),
  );
  const names = (): string[] => {
    const byLine = new Map(Object.entries(vector.lines).map(([name, line]) => [line, name]));
    return read().split('\n').filter(Boolean).map((l) => byLine.get(l) as string);
  };
  const vectorOpen = (enc: string): string => decrypt(enc, Buffer.from(vector.key_hex, 'hex'));
  const text = 'I use Neovim as my editor';

  it('reads the shared vector', () => {
    expect(vectorOpen(vector.loser_claim_enc)).toBe(vector.claim_json);
  });

  it.each(vector.forget_cases)('$name', (c: any) => {
    fs.writeFileSync(file, Object.values(vector.lines).map((l) => `${l}\n`).join(''));

    const result = removeDecisionRows({ ids: c.ids, owner: vector.owner, text: c.text ?? undefined, open: vectorOpen });

    expect(names()).toEqual(c.kept);
    expect(result.unopened).toBe(c.unopened);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['decisions.jsonl']);
  });

  it('forgetting a memory that pin brought back removes the old row', () => {
    // L was replaced by W; pin brought L back as L2.
    appendDecisionLog(entry('l', 'w', CLAIM), KEY);

    removeDecisionRows({ ids: ['l2'], text: 'MARKER the old memory', open });

    expect(findLoserClaimInDecisionLog('l', OWNER, open)).toBeNull();
  });

  it('compares a row that holds half a character in the clean form', () => {
    appendDecisionLog(entry('l', 'w', CLAIM.replace('the old memory', 'the old memory \\ud83d')), KEY);

    removeDecisionRows({ ids: ['l2'], text: 'MARKER the old memory', open });

    expect(findLoserClaimInDecisionLog('l', OWNER, open)).toBeNull();
  });

  it('forgetting the replacement keeps the memory it replaced', () => {
    appendDecisionLog(entry('l', 'w', CLAIM), KEY);

    removeDecisionRows({ ids: ['w'], text: 'the wrong replacement', open });

    expect(findLoserClaimInDecisionLog('l', OWNER, open)).toBe(CLAIM);
  });

  it('leaves the file alone when no row matches', () => {
    fs.writeFileSync(file, plain('a', 'b'));
    const before = fs.statSync(file).ino;

    removeDecisionRows({ ids: ['other'], owner: OWNER });

    expect(fs.statSync(file).ino).toBe(before);
  });
});

describe('a damaged or unreadable file', () => {
  it('drops a row that lost its start', () => {
    fs.writeFileSync(file, `MARKER the old memory","mode":"active"}\n[1]\n${plain('a', 'b')}`);

    sealDecisionLog(KEY);

    expect(read()).not.toContain('MARKER');
    expect(rows().map((r) => r.existing_claim_id)).toEqual(['a']);
  });

  it('is not replaced when it cannot be read', () => {
    fs.writeFileSync(file, plain('a', 'b'));
    fs.chmodSync(file, 0o000);

    appendDecisionLog(entry('c', 'd'), KEY);

    fs.chmodSync(file, 0o600);
    expect(read()).toBe(plain('a', 'b'));
  });

  it('keeps the old file when the new one does not read back', () => {
    fs.writeFileSync(file, plain('a', 'b'));
    const real = fs.readFileSync;
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(((p: any, o?: any) =>
      String(p).includes('.tmp-') ? Buffer.from('cut') : real(p, o)) as typeof fs.readFileSync);
    try {
      sealDecisionLog(KEY);
    } finally {
      spy.mockRestore();
    }

    expect(read()).toBe(plain('a', 'b'));
    expect(fs.readdirSync(dir)).toEqual(['decisions.jsonl']);
  });

  it('keeps a link and encrypts its target', () => {
    const target = path.join(dir, 'elsewhere.jsonl');
    fs.writeFileSync(target, plain('a', 'b'));
    fs.symlinkSync(target, file);

    sealDecisionLog(KEY);

    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).not.toContain('MARKER');
  });
});

describe('built server (dist/index.js)', () => {
  it('encrypts old rows when it starts with its credentials', async () => {
    const stateDir = fs.mkdtempSync(path.join(dir, 'state-'));
    const log = path.join(stateDir, 'decisions.jsonl');
    fs.writeFileSync(log, plain('a', 'b'));
    // Stands in for the relay and the chain: the child sends nothing outside.
    const preload = path.join(stateDir, 'fake-network.cjs');
    fs.writeFileSync(
      preload,
      `global.fetch = async (input, init) => {
         const body = init && init.body ? JSON.parse(init.body) : {};
         const reply = (value) => new Response(JSON.stringify(value), {
           status: 200, headers: { 'content-type': 'application/json' } });
         if (body.jsonrpc) {
           return reply({ jsonrpc: '2.0', id: body.id, result: '0x' + '0'.repeat(24) + '11'.repeat(20) });
         }
         return reply({ user_id: 'u1', tier: 'free', chain_id: 100, data_edge_address: '0x' + '22'.repeat(20) });
       };`,
    );
    const child = spawn(process.execPath, ['--require', preload, path.join(__dirname, '..', 'dist', 'index.js')], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: stateDir,
        TOTALRECLAW_STATE_DIR: stateDir,
        TOTALRECLAW_SERVER_URL: 'http://relay.test',
        TOTALRECLAW_RECOVERY_PHRASE: `${'abandon '.repeat(11)}about`,
      },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    try {
      const deadline = Date.now() + 60_000;
      while (read().includes('MARKER') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      child.kill('SIGKILL');
    }
    expect(read()).not.toContain('MARKER');
    expect(read()).toContain('loser_claim_enc');

    function read(): string {
      return fs.readFileSync(log, 'utf-8');
    }
  }, 120_000);
});
