/**
 * The server's forgotten list (#1075). With an account it is the saved, shared
 * file; without one (self-hosted, not set up yet) it lives in memory. The
 * account is asked for at each call, so it follows an account change by itself.
 */

import { ForgottenList, type ForgottenEntry } from './guard.js';
import type { SharedForgottenList } from './ledger.js';

export class AccountForgottenList extends ForgottenList {
  private failed = false;

  constructor(private readonly open: () => SharedForgottenList | null) {
    super();
  }

  /** A list that cannot be opened stops no save: memory only, and it says so. */
  private account(): SharedForgottenList | null {
    try {
      const list = this.open();
      this.failed = false;
      return list;
    } catch (err) {
      if (!this.failed) {
        console.error(`[forget] the list of forgotten memories cannot be opened (${err instanceof Error ? err.name : 'error'})`);
      }
      this.failed = true;
      return null;
    }
  }

  /** False when the id was already listed. */
  override add(entry: ForgottenEntry): boolean {
    const saved = this.account();
    return saved ? saved.add(entry) : super.add(entry);
  }

  override get(id: string): ForgottenEntry | undefined {
    const saved = this.account();
    return saved ? saved.get(id) : super.get(id);
  }

  override askedAbout(ids: readonly string[]): void {
    const saved = this.account();
    if (saved) saved.askedAbout(ids);
    else super.askedAbout(ids);
  }

  override remove(id: string): void {
    const saved = this.account();
    if (saved) saved.remove(id);
    else super.remove(id);
  }

  override entries(): ForgottenEntry[] {
    return this.account()?.entries() ?? super.entries();
  }

  override get size(): number {
    return this.account()?.size ?? super.size;
  }

  /** Only what is in memory: the file belongs to its account and stays. */
  override clear(): void {
    super.clear();
  }

  /** True when nothing waits to be saved and the list in use can be read. */
  isSaved(): boolean {
    const saved = this.account();
    return !this.failed && (!saved || (saved.flush() && !saved.blockedNow));
  }

  /** True when a save could not be checked against the whole list. */
  get cannotRead(): boolean {
    const saved = this.account();
    return this.failed || (saved?.cannotRead ?? false);
  }

  /** True when some forgotten memories cannot be read from disk, also older ones. */
  get unreadable(): boolean {
    const saved = this.account();
    return this.failed || (saved?.unreadable ?? false);
  }

  /** Entries this process took off the full list. */
  get dropped(): number {
    return this.account()?.dropped ?? 0;
  }
}

type ToolAnswer = { content: Array<{ type: string; text: string }> };

const CHECK_OFF =
  'The list of forgotten memories cannot be read, so this save was not checked against all of it. Tell the user.';

/** A save goes on when the list cannot be read; the answer says so. */
export function withForgottenCheck<R extends ToolAnswer>(answer: R, list: AccountForgottenList): R {
  if (!list.cannotRead) return answer;
  const [first, ...rest] = answer.content;
  const body = JSON.parse(first.text) as Record<string, unknown>;
  return { ...answer, content: [{ ...first, text: JSON.stringify({ ...body, forgotten_check: CHECK_OFF }) }, ...rest] };
}
