/**
 * Functions of `src/index.ts` that it does not export. The file starts a server
 * when it loads, so its source runs here without the last call (`main()`). The
 * modules it needs come from jest, so `jest.mock` in the test file applies.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export type Handler = (state: never, args: unknown) => Promise<{ content: Array<{ text: string }> }>;

export function indexHandlers<K extends string>(...names: K[]): Record<K, Handler> {
  const dir = path.join(__dirname, '..', '..', 'src');
  const src = fs.readFileSync(path.join(dir, 'index.ts'), 'utf-8');
  const end = src.lastIndexOf('\nmain()');
  expect(end).toBeGreaterThan(0);
  const js = ts.transpileModule(
    `${src.slice(src.startsWith('#!') ? src.indexOf('\n') : 0, end)}\nexport { ${names.join(', ')} };\n`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
  ).outputText;
  const mod = { exports: {} as Record<K, Handler> };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const load = (id: string) => require(id.startsWith('.') ? path.join(dir, id.replace(/\.js$/, '')) : id);
  new Function('require', 'module', 'exports', '__dirname', '__filename', js)(
    load, mod, mod.exports, dir, path.join(dir, 'index.js'),
  );
  return mod.exports;
}
