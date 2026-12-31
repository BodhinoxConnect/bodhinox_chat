// v2.3-d: what a backup of a campaign takes from the campaign, for its SMS (./run) and its email (./email): the values and the limits.
import type { TenantTransaction } from '@/lib/db/tenant';
import type { CheckedFallback } from './check';
import { FALLBACK_MAX_DEFAULT, type FallbackValue, type FallbackValues } from './rule';
import type { FallbackStop } from './settle';

/** A campaign's values come from the contact as it is now, like those of an SMS campaign. */
export async function campaignValues(tx: TenantTransaction, accountId: string, contactId: string, values: Record<string, FallbackValue>): Promise<Omit<FallbackValues, 'email'>> {
  const { paramsSql } = await import('@/lib/broadcasts/create-campaign');
  const named = Object.entries(values);
  const own = named.filter(([, v]) => v.type !== 'stop_link');
  const mappings = Object.fromEntries(own) as Parameters<typeof paramsSql>[1]['variables'];
  const [row] = await tx.$queryRaw<{ params: string[] }[]>`SELECT ${paramsSql(accountId, { variables: mappings }, own.map(([name]) => name), false)} AS params
    FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${contactId}::uuid`;
  return { values: Object.fromEntries(own.map(([name], i) => [name, row?.params[i] ?? ''])), stop_links: named.filter(([, v]) => v.type === 'stop_link').map(([name]) => name),
    customer_values: own.filter(([, v]) => v.type !== 'static').map(([name]) => name) };
}

/** For a campaign, under a lock, so also with several workers: one backup per person, however many lines a file had with the number (its values are the
 * contact's, so the texts would be the same), and never more people than the campaign's own maximum, by SMS, by email or by both. A backup that was
 * stopped gives its place back. */
export async function campaignStop(tx: TenantTransaction, accountId: string, row: CheckedFallback['row']): Promise<FallbackStop | null> {
  if (row.source_kind !== 'campaign') return null;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`fallback:${row.source_id}`}, 0))`;
  const [{ used, person, most }] = await tx.$queryRaw<{ used: number; person: number; most: number | null }[]>`SELECT u.used, u.person,
    (SELECT fallback_max FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${row.source_id}::uuid) AS most
    FROM (SELECT count(*)::int AS used, (count(*) FILTER (WHERE contact_id=${row.contact_id}::uuid))::int AS person FROM message_fallbacks
      WHERE account_id=${accountId}::uuid AND source_kind='campaign' AND source_id=${row.source_id}::uuid AND state IN ('running','done')) u`;
  return person ? 'already_sent' : used < (most ?? FALLBACK_MAX_DEFAULT) ? null : 'limit_reached';
}
