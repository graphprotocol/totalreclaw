/** The embedding library's usage reports are switched off before it loads. */
import fs from 'node:fs';
import path from 'node:path';

const VAR = 'ORT_DISABLE_TELEMETRY';

describe('the embedding library usage reports', () => {
  const before = process.env[VAR];
  afterEach(() => {
    if (before === undefined) delete process.env[VAR];
    else process.env[VAR] = before;
  });

  const atLoad = (value?: string): string | undefined => {
    if (value === undefined) delete process.env[VAR];
    else process.env[VAR] = value;
    let seen: string | undefined = 'not loaded';
    jest.isolateModules(() => {
      jest.doMock('@huggingface/transformers', () => {
        seen = process.env[VAR];
        return { AutoTokenizer: {}, AutoModel: {}, env: {} };
      });
      require('../src/subgraph/embedding');
    });
    return seen;
  };

  test('are switched off before the library loads', () => {
    expect(atLoad()).toBe('1');
    expect(atLoad('')).toBe('1');
  });

  test('a value that is set already is not written over here', () => {
    expect(atLoad('true')).toBe('true');
  });

  test('one file loads the library, so every way in passes the line above it', () => {
    const src = path.join(__dirname, '..', 'src');
    const loads = (fs.readdirSync(src, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts'))
      .filter((f) => /(from |import\(|require\()\s*['"](@huggingface\/transformers|onnxruntime[^'"]*)['"]/.test(
        fs.readFileSync(path.join(src, f), 'utf8'),
      ));
    expect(loads).toEqual([path.join('subgraph', 'embedding.ts')]);
  });
});
