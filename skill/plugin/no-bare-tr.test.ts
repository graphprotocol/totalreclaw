/**
 * #928: no string that an agent or a user reads may advise a bare `tr`
 * command. On their host `tr` is coreutils, so the command does nothing and
 * the agent reports a save that never happened.
 *
 * Checks the string literals of the shipped sources (comments do not count)
 * and the whole text of the shipped docs and the guides. To warn against the
 * command, write "a bare `tr` command", without a subcommand. To name the CLI,
 * use `openclaw totalreclaw <sub>` or `node "$TR_CLI" <sub>`.
 *
 * Run with: npx tsx no-bare-tr.test.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const BARE_TR =
  /(?<![\w./-])tr\s+(?:status|pair|remember|recall|forget|pin|unpin|retype|set[_-]scope|export|import|upgrade|onboard|--?[a-z]|<)/g;

/** The text of every string literal; `+` chains and template holes are joined. */
function stringsOf(file: string): string[] {
  const src = ts.createSourceFile(file, fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const textOf = (node: ts.Node): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((s) => (textOf(s.expression) ?? '<x>') + s.literal.text).join('');
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = textOf(node.left);
      const right = textOf(node.right);
      return left === null && right === null ? null : (left ?? '<x>') + (right ?? '<x>');
    }
    return null;
  };
  const visit = (node: ts.Node): void => {
    const text = textOf(node);
    if (text !== null) out.push(text);
    else ts.forEachChild(node, visit);
  };
  visit(src);
  return out;
}

function walk(dir: string, keep: (name: string) => boolean): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) return [];
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full, keep);
    return keep(e.name) ? [full] : [];
  });
}

const sources = walk(
  ROOT,
  (n) => /\.(ts|mjs)$/.test(n) && !n.endsWith('.test.ts') && n !== 'run-tests.mjs' && n !== 'memory-banner-legacy.ts',
);
const docs = [
  ...['SKILL.md', 'README.md', 'skill.json', 'openclaw.plugin.json'].map((f) => path.join(ROOT, f)),
  ...walk(path.join(ROOT, '../../docs/guides'), (n) => n.endsWith('.md')),
  path.join(ROOT, '../../docs/SECURITY.md'),
];

const offenders: string[] = [];
function check(file: string, text: string): void {
  for (const m of text.matchAll(BARE_TR)) {
    const around = text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, ' ');
    offenders.push(`${path.relative(ROOT, file)}: …${around}…`);
  }
}
for (const file of sources) for (const s of stringsOf(file)) check(file, s);
for (const file of docs) check(file, fs.readFileSync(file, 'utf-8'));

// The check itself must see the shapes that caused the bug.
const catches = (s: string): boolean => new RegExp(BARE_TR.source).test(s);
const selfTest =
  catches('run `tr remember "x"` in a shell') &&
  catches('Run: tr pair --json') &&
  catches('tr <command>') &&
  !catches('node "$TR_CLI" pair --json') &&
  !catches('node tr-cli.js forget <factId>') &&
  !catches('a bare `tr` command runs coreutils');

if (!selfTest) console.log('not ok - the pattern does not match what it should');
for (const o of offenders) console.log(`  ${o}`);
console.log(`${offenders.length === 0 ? 'ok' : 'not ok'} - ${offenders.length} bare \`tr\` command(s) in agent-visible text`);
if (!selfTest || offenders.length > 0 || sources.length < 20 || docs.length < 5) process.exit(1);
