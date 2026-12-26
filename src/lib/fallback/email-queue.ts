// v2.3-e: the job of a backup email, in a file that sends nothing: the delivery reports queue it (./trigger, ./settle).
import type { TenantTransaction } from '@/lib/db/tenant';
import { EMAIL_LIMITS } from '@/lib/commerce/email-limits';
import { SMS_SEND_ATTEMPTS } from '@/lib/sms/config';

/** The send record of the one backup email. */
export const fallbackEmailKey = (fallbackId: string) => `fallback:${fallbackId}:email`;

/** Marketing emails have a lane of their own, as promotional SMS have: those of a night all wait for the end of the quiet hours. */
const laneOf = (accountId: string, marketing: boolean) => `fallback:email:${marketing ? 'promo:' : ''}${accountId}`;
const GAP_MS = 60_000 / EMAIL_LIMITS.perMinute;

/** `from`, or the first moment after the workspace's other waiting backup emails, at the pace of shop email: the mail server also sends sign-in mail. */
export async function emailSlot(tx: TenantTransaction, accountId: string, marketing: boolean, from: Date): Promise<Date> {
  const [{ last }] = await tx.$queryRaw<{ last: Date | null }[]>`SELECT max(run_at) AS last FROM jobs WHERE lane_key=${laneOf(accountId, marketing)}
    AND status='pending' AND run_at < ${from}::timestamptz + interval '11 hours'`;
  return last && last.getTime() + GAP_MS > from.getTime() ? new Date(last.getTime() + GAP_MS) : from;
}

/** `dedupe`: one job per backup and purpose, ever. */
export async function queueFallbackEmail(tx: TenantTransaction, accountId: string, id: string, input: { marketing: boolean; due: Date; dedupe: string }): Promise<void> {
  const at = await emailSlot(tx, accountId, input.marketing, input.due);
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, max_attempts, run_at)
    VALUES('fallback.run', ${accountId}::uuid, ${JSON.stringify({ fallbackId: id, step: 'email' })}::jsonb, ${input.dedupe}, ${laneOf(accountId, input.marketing)}, ${SMS_SEND_ATTEMPTS}, ${at})
    ON CONFLICT (dedupe_key) DO NOTHING`;
}
