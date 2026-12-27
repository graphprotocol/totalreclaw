import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { noteCaptureOn, readOffTime } from '../src/capture/extract-off.js';

it('counts an off time from the beginning when the clock went back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'off-'));
  const file = path.join(dir, 'extract-off');
  try {
    fs.writeFileSync(file, '2000');
    expect(noteCaptureOn(file, 1000)).toEqual({ from: 0, to: 1000 });
    expect(readOffTime(file)).toEqual({ from: 0, to: 1000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
