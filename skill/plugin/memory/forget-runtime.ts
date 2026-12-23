/** `memory_forget` over the plugin's live account state (#934). */

import { buildForgetDeps, type ForgetAccount } from './forget-deps.js';
import { pinConfirmations } from './pin-confirm.js';
import { createForgetOp, forgottenLists, recentWrites, type ForgetResult } from './forget-op.js';

export type TrForgetFn = (memoryId: string, confirmToken?: unknown) => Promise<ForgetResult>;

export interface NativeForgetCtx {
  ensureInit: () => Promise<void>;
  /** `null` when not paired, or on a self-hosted server. */
  account: () => ForgetAccount | null;
}

export function buildNativeForget(ctx: NativeForgetCtx): TrForgetFn {
  const forget = createForgetOp(undefined, recentWrites, forgottenLists);
  return async (memoryId, confirmToken) => {
    const speaker = pinConfirmations.currentSpeaker;
    try {
      await ctx.ensureInit();
      const account = ctx.account();
      if (!account) return { deleted: false, error: 'Forget is not available: it needs a paired account on the managed service.' };
      return await forget(buildForgetDeps(account), memoryId, confirmToken, speaker);
    } catch (err) {
      return { deleted: false, error: `Forget failed: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}` };
    }
  };
}
