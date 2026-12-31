/**
 * When an own-file import last sent something (rule 15). The index is some
 * seconds behind, so a run that starts soon after waits before it reads what is
 * stored. `<state_dir>/import-last-send-<eoa>`: Unix time in ms, ASCII digits,
 * the same file in all three clients.
 */
import fs from 'node:fs';
import path from 'node:path';

const WAIT_MS = 60_000;
const STEP_MS = 5_000;

export const lastSendFile = (stateDir: string, eoa: string): string =>
  path.join(stateDir, `import-last-send-${eoa.toLowerCase()}`);

export function noteSend(file: string, now: number): boolean {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, String(Math.floor(now)), { mode: 0o600 });
    fs.renameSync(temp, file);
    return true;
  } catch {
    // The import goes on; a rerun within a minute may store the last batch twice.
    return false;
  }
}

/** Null without the file. */
function read(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : '';
  }
}

/**
 * One run's view of the file: what it held when the run's wait ended, then what
 * the run wrote. Anything else means another program is sending an import, and
 * the run stops before its next send. It does not write over that program's time.
 */
export function watchSends(file: string) {
  let expected = read(file);
  let seen = false;
  const others = (): boolean => (seen ||= read(file) !== expected);
  return {
    others,
    note(now: number): void {
      if (!others() && noteSend(file, now)) expected = String(Math.floor(now));
    },
  };
}

/** Until when to wait. A time in the future, or a file that cannot be read: a minute from now. */
function until(content: string, now: number): number {
  const at = /^\d+$/.test(content) ? Number(content) : NaN;
  return at <= now ? at + WAIT_MS : now + WAIT_MS;
}

/** True while the last send is less than a minute old. */
export function sentJustNow(file: string, now: number): boolean {
  const content = read(file);
  return content !== null && until(content, now) > now;
}

/** Waits, and reads the time again. Ends early when `goOn` says no. */
export async function waitForLastSend(file: string, run: {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  goOn: () => boolean;
  say: (line: string) => void;
}): Promise<void> {
  let seen: string | null = null;
  let said = false;
  for (;;) {
    const content = read(file);
    // The same content as last time is waited out: a bad one costs one minute only.
    if (content === null || content === seen) return;
    seen = content;
    const end = until(content, run.now());
    while (run.now() < end) {
      if (!run.goOn()) return;
      if (!said) run.say('Waiting a moment until the last import is visible.');
      said = true;
      await run.sleep(Math.min(STEP_MS, end - run.now()));
    }
  }
}
