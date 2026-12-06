// Shared steps of the /api/support/* routes: the signed-in member (any role, from the live session
// and membership), the Origin + CSRF proof on writes, per-member rate limits, and Khaga's turn after
// a member message in a thread that is still with Khaga.

import { AuthError } from '@/lib/auth/errors';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { answerWithKhaga } from './khaga';
import { addKhagaMessage, khagaHistory, type SupportCtx } from './support';

class RateLimitedError extends AuthError {
  constructor() { super('Too many requests. Try again shortly.', 429, 'rate_limited'); }
}

/** The member for a support route. Writes also pass assertMutation. Throws AuthError (401/403/429). */
export async function supportMember(request: Request, opts: { write?: boolean } = {}): Promise<SupportCtx> {
  const session = await requireSession(request);
  if (opts.write) await assertMutation(request, session);
  const limit = await checkRateLimit(`support:${opts.write ? 'write' : 'read'}:${session.userId}`,
    opts.write ? RATE_LIMITS.supportWrite : RATE_LIMITS.supportRead);
  if (!limit.success) throw new RateLimitedError();
  return { accountId: session.accountId, userId: session.userId, role: session.role };
}

/** Khaga answers the latest member message of a thread still with Khaga. Never throws on the AI side. */
export async function khagaTurn(ctx: SupportCtx, conversationId: string): Promise<void> {
  const [user, account] = await Promise.all([
    checkRateLimit(`khaga:user:${ctx.userId}`, RATE_LIMITS.khagaUser),
    checkRateLimit(`khaga:account:${ctx.accountId}`, RATE_LIMITS.khagaAccount),
  ]);
  const history = await khagaHistory(ctx, conversationId);
  const answer = await answerWithKhaga(ctx.accountId, history, { allowModel: user.success && account.success });
  await addKhagaMessage(ctx, conversationId, answer);
}
