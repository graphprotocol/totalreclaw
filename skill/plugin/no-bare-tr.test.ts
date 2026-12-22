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
  /(?<![\w./<-])tr\s+(?:status|pair|remember|recall|forget|pin|unpin|retype|set[_-]scope|export|import|upgrade|onboard|--(?:json|url-pin|help|format|reason|local|replace|version)|-[hV]\b|<)/g;

/** The text of every string literal; `+` chains and template holes are joined. */
function stringsIn(name: string, code: string): string[] {
  const src = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  // A part that is not a literal becomes NUL; `inner` collects it for its own visit.
  const textOf = (node: ts.Node, inner: ts.Node[]): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return textOf(node.expression, inner);
    const part = (n: ts.Node): string => {
      const text = textOf(n, inner);
      if (text !== null) return text;
      inner.push(n);
      return '\0';
    };
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((s) => part(s.expression) + s.literal.text).join('');
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const mark = inner.length;
      const left = textOf(node.left, inner);
      const right = textOf(node.right, inner);
      if (left === null && right === null) {
        inner.length = mark;
        return null;
      }
      if (left === null) inner.push(node.left);
      if (right === null) inner.push(node.right);
      return (left ?? '\0') + (right ?? '\0');
    }
    return null;
  };
  const visit = (node: ts.Node): void => {
    const inner: ts.Node[] = [];
    const text = textOf(node, inner);
    if (text === null) ts.forEachChild(node, visit);
    else {
      out.push(text);
      inner.forEach(visit);
    }
  };
  visit(src);
  return out;
}

const stringsOf = (file: string): string[] => stringsIn(file, fs.readFileSync(file, 'utf-8'));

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
  !catches('a bare `tr` command runs coreutils') &&
  !catches('<tr class="row">') &&
  !catches("cat x | tr -d '\\n' | tr -s ' '") &&
  catches('tr --json status') &&
  catches('tr -h');

// And it must see literals inside ternaries, calls and parentheses.
const found = (code: string): number => stringsIn('t.ts', code).filter(catches).length;
for (const [code, want] of [
  ["const a = 'Err: ' + (x ? 'run tr pair' : 'run tr status');", 2],
  ["const a = `Err: ${f('tr remember x')}`;", 1],
  ["const a = 'x ' + ('tr ' + 'pair');", 1],
  ["const a = `<tr ${attrs}>` + 'tr ' + n;", 0],
] as const) {
  if (found(code) !== want) {
    console.log(`not ok - ${found(code)} finding(s), expected ${want}: ${code}`);
    process.exitCode = 1;
  }
}

if (!selfTest) console.log('not ok - the pattern does not match what it should');
for (const o of offenders) console.log(`  ${o}`);
console.log(`${offenders.length === 0 ? 'ok' : 'not ok'} - ${offenders.length} bare \`tr\` command(s) in agent-visible text`);
if (!selfTest || offenders.length > 0 || sources.length < 20 || docs.length < 5) process.exit(1);
