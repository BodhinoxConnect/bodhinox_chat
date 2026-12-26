/**
 * One discount code per person in a WhatsApp campaign (backlog 341). Server only.
 *
 * The code is made right before that person's message, after every reason to skip them, and committed on
 * broadcast_recipients.coupon_code before the provider is called. The recipient row is locked meanwhile, so a retry, a
 * resumed pass or a second worker finds the same code. Codes are never logged.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { checkoutOpenTx, findCouponTx, issueAutoCouponTx } from '@/lib/commerce/coupons';
import type { OneTimeCode } from '@/lib/commerce/one-time-code-config';

/** Stored on a person left out because the shop stopped taking orders; "Retry failed" tries them again. */
export const CHECKOUT_OFF_SKIP_MESSAGE = 'Skipped: the shop checkout is off, so a discount code could not be used';

/**
 * This recipient's code. The hours count from the send, so a saved code that already lost a tenth of its hours is replaced
 * by a new one, but only while every earlier send of this message (`intentKeys`) was clearly refused: once one went out, or
 * may have, the code in it stays. Null when the shop's checkout is off and nothing went out yet: the person is left out.
 */
export async function recipientOneTimeCode(input: {
  accountId: string; recipientId: string; intentKeys: readonly string[]; setting: OneTimeCode; now?: Date;
}): Promise<string | null> {
  const { accountId, recipientId, setting, now = new Date() } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<{ coupon_code: string | null }[]>`SELECT coupon_code FROM broadcast_recipients
      WHERE account_id=${accountId}::uuid AND id=${recipientId}::uuid FOR UPDATE`;
    if (!row) throw new Error('Broadcast recipient missing');
    if (row.coupon_code) {
      const [open] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM outbound_intents WHERE account_id=${accountId}::uuid
        AND idempotency_key = ANY(${input.intentKeys.map((key) => `${accountId}:${key}`)}::text[]) AND status<>'failed' LIMIT 1`;
      if (open) return row.coupon_code;
    }
    if (!(await checkoutOpenTx(tx, accountId))) return null;
    if (row.coupon_code) {
      const saved = await findCouponTx(tx, accountId, row.coupon_code);
      if (saved?.ends_at && saved.ends_at.getTime() - now.getTime() >= setting.hours * 3_600_000 * 0.9) return saved.code;
    }
    const { code } = await issueAutoCouponTx(tx, accountId, { source: 'campaign', percentBps: setting.percent * 100, hours: setting.hours, now });
    await tx.$executeRaw`UPDATE broadcast_recipients SET coupon_code=${code} WHERE account_id=${accountId}::uuid AND id=${recipientId}::uuid`;
    return code;
  }, getWorkerPrisma());
}
