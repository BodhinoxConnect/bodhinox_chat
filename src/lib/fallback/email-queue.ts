// v2.3-e: the job of a backup email, in a file that sends nothing: the delivery reports queue it (./trigger, ./settle).
import type { TenantTransaction } from '@/lib/db/tenant';
import { EMAIL_LIMITS } from '@/lib/commerce/email-limits';
import { SMS_SEND_ATTEMPTS } from '@/lib/sms/config';
import { MARKETING_LIMIT_CODE } from '@/lib/whatsapp/send-refusal-codes';
import type { FallbackKind, FallbackRule } from './rule';

/** The send record of the one backup email. */
export const fallbackEmailKey = (fallbackId: string) => `fallback:${fallbackId}:email`;

export type EmailLane = 'campaign' | 'promo' | 'notice';
/** Every email of a campaign counts as marketing, whatever the category of its WhatsApp template: nobody approves the text of an email. The other three are
 * marketing when their message was. So only a 'notice' is a service email. */
export const emailLane = (kind: FallbackKind, rule: Pick<FallbackRule, 'marketing'>, code: number | null): EmailLane =>
  (kind === 'campaign' ? 'campaign' : rule.marketing || code === MARKETING_LIMIT_CODE ? 'promo' : 'notice');
const laneOf = (accountId: string, lane: EmailLane) => `fallback:email:${lane === 'notice' ? '' : `${lane}:`}${accountId}`;

/** A lane sends one at a time, this far apart: two thirds of the pace of shop email for campaigns and a sixth for each of the others, together never more than
 * that pace. The mail server also sends sign-in mail. */
export const EMAIL_GAP_MS: Record<EmailLane, number> = { campaign: 90_000 / EMAIL_LIMITS.perMinute, promo: 360_000 / EMAIL_LIMITS.perMinute, notice: 360_000 / EMAIL_LIMITS.perMinute };

/** The first free moment of the lane from `from` on, also between two waiting emails: one that is held until the morning delays nobody before it. */
export async function emailSlot(tx: TenantTransaction, accountId: string, lane: EmailLane, from: Date): Promise<Date> {
  const gap = EMAIL_GAP_MS[lane], before = new Date(from.getTime() - gap);
  const [{ taken }] = await tx.$queryRaw<{ taken: Date }[]>`SELECT taken FROM (SELECT taken, lead(taken) OVER (ORDER BY taken) AS next FROM (
      SELECT ${before}::timestamptz AS taken UNION ALL SELECT run_at FROM jobs WHERE lane_key=${laneOf(accountId, lane)} AND status='pending' AND run_at > ${before}::timestamptz) j) s
    WHERE next IS NULL OR next >= taken + ${2 * gap}::int * interval '1 millisecond' ORDER BY taken LIMIT 1`;
  return new Date(taken.getTime() + gap);
}

/** `dedupe`: one job per backup and purpose, ever. */
export async function queueFallbackEmail(tx: TenantTransaction, accountId: string, id: string, input: { lane: EmailLane; due: Date; dedupe: string }): Promise<void> {
  const at = await emailSlot(tx, accountId, input.lane, input.due);
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, max_attempts, run_at)
    VALUES('fallback.run', ${accountId}::uuid, ${JSON.stringify({ fallbackId: id, step: 'email' })}::jsonb, ${input.dedupe}, ${laneOf(accountId, input.lane)}, ${SMS_SEND_ATTEMPTS}, ${at})
    ON CONFLICT (dedupe_key) DO NOTHING`;
}
