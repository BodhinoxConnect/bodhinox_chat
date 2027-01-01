// Backlog 72: the rules behind "Only people who opted in" and "Only these countries" (./audience-limits-flag), for the count, for the
// people a campaign is made for, and again before each send. Opted in is the contact's WhatsApp consent, as in segments (audience/filter).
import { Prisma } from '@prisma/client';
import { CALLING_CODES } from '@/lib/analytics/calling-codes';
import { compileAudienceFilter } from '@/lib/audience/filter';
import { AuthError } from '@/lib/auth/errors';
import type { TenantTransaction } from '@/lib/db/tenant';
import { campaignAudienceLimitsEnabled, hasAudienceLimits, type AudienceLimits } from './audience-limits-flag';

export const NOT_OPTED_IN_SKIP_MESSAGE = 'Contact is no longer opted in';

/** Only a WhatsApp campaign can have them, and only with the switch. */
export function assertAudienceLimits(audience: AudienceLimits, channel: 'whatsapp' | 'instagram' | 'sms' = 'whatsapp'): void {
  if (!hasAudienceLimits(audience)) return;
  if (!campaignAudienceLimitsEnabled()) throw new AuthError('Choosing only people who opted in, or countries, is not available', 400, 'campaign_input');
  if (channel !== 'whatsapp') throw new AuthError('Only people who opted in, and countries, can be chosen for WhatsApp campaigns only', 400, 'campaign_input');
}

/** The contact `c` opted in to WhatsApp and did not stop. */
export const optedInSql = (accountId: string): Prisma.Sql =>
  compileAudienceFilter(accountId, { match: 'all', conditions: [{ field: 'consent', kind: 'whatsapp_opt_in', op: 'given' }] });

/** The number (digits only) is of one of the countries, by the longest calling code it starts with (countryForPhone); false when that is not known. */
export function inCountriesSql(phone: Prisma.Sql, countries: readonly string[]): Prisma.Sql {
  const codes = Prisma.sql`${JSON.stringify(CALLING_CODES)}::jsonb`;
  const by = [4, 3, 2, 1].map((length) => Prisma.sql`${codes}->>left(${phone},${length}::int)`);
  return Prisma.sql`COALESCE(${phone} ~ '^[0-9]{8,15}$' AND COALESCE(${Prisma.join(by)}) = ANY(${[...countries]}::text[]), false)`;
}

/** Whether a campaign was made for people who opted in, from its stored audience_filter. */
export function storedOnlyOptedIn(audienceFilter: unknown): boolean {
  const stored = (audienceFilter as { onlyOptedIn?: unknown } | null)?.onlyOptedIn;
  return stored !== undefined && stored !== null && stored !== false;
}

/**
 * Whether this recipient must be skipped because there is no opt-in on the contact now (recipients are fixed when the campaign is made,
 * and a merge can move one to a contact who never opted in). A contact who cannot be read counts as not opted in. Never true once one of
 * their send intents went out or may have: that send is replayed by dispatchOnce, not repeated, and must keep its own result.
 */
export async function optInGone(tx: TenantTransaction, accountId: string, input: { recipientId: string; intentKeys: readonly string[] }): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ gone: boolean }[]>(Prisma.sql`
    SELECT NOT EXISTS(SELECT 1 FROM broadcast_recipients r JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
        WHERE r.account_id=${accountId}::uuid AND r.id=${input.recipientId}::uuid AND ${optedInSql(accountId)})
      AND NOT EXISTS(SELECT 1 FROM outbound_intents i WHERE i.account_id=${accountId}::uuid
        AND i.idempotency_key = ANY(${input.intentKeys.map((key) => `${accountId}:${key}`)}::text[]) AND i.status<>'failed') AS gone`);
  return row?.gone !== false;
}
