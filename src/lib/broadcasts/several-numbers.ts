// ============================================================
// Which number each person of a campaign is sent to from (backlog 74). Server only; the switch is in several-numbers-flag.
//
// broadcast_recipients.whatsapp_config_id is the person's number; NULL means the campaign's (broadcasts.whatsapp_config_id), also
// for people already sent to. It is set when the campaign is made (number-choice) and no pass chooses again. Only a member's "Send
// the remaining people of this number from ..." changes it, for people nothing was sent to, and the campaign's own number stays.
// broadcasts.number_mode says that people may have their own number: every waiting person then has one. Passes and readers go by
// these columns, never by the switch.
//
// A campaign "waits on" a number while somebody waiting has it. So a number nobody waits on any more (all moved away) neither
// holds nor pauses the campaign, and one that is not the main number does.
// ============================================================

import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';

/** The number of recipient `r` of campaign `b`. */
export const PERSON_NUMBER = 'COALESCE(r.whatsapp_config_id, b.whatsapp_config_id)';
export const personNumberSql = Prisma.raw(PERSON_NUMBER);

/** SQL boolean over `broadcasts` (no alias): its number is one of these, or with several numbers somebody waits on one of them. */
export const waitsOnSql = (numberIds: readonly string[]) => Prisma.sql`(
  (broadcasts.number_mode IS NULL AND broadcasts.whatsapp_config_id = ANY(${[...numberIds]}::uuid[]))
  OR (broadcasts.number_mode IS NOT NULL AND EXISTS (SELECT 1 FROM broadcast_recipients w
    WHERE w.account_id=broadcasts.account_id AND w.broadcast_id=broadcasts.id AND w.status IN ('pending','held')
      AND w.whatsapp_config_id = ANY(${[...numberIds]}::uuid[]))))`;

/** SQL condition on recipient `r`: not on one of these numbers. */
export const notOnSql = (numberIds: readonly string[]) =>
  numberIds.length ? Prisma.sql`AND (r.whatsapp_config_id = ANY(${[...numberIds]}::uuid[])) IS NOT TRUE` : Prisma.empty;
/** The same as a filter of the data client; null without numbers. */
export const notOnFilter = (numberIds: readonly string[]): string | null =>
  numberIds.length ? `whatsapp_config_id.is.null,and(${numberIds.map((id) => `whatsapp_config_id.neq.${id}`).join(',')})` : null;

/** The numbers people in these statuses have, with how many; null for a campaign with one number. An unclear send does not count. */
export async function numbersInUse(tx: TenantTransaction, accountId: string, broadcastId: string, statuses: readonly string[]):
  Promise<{ id: string; people: number }[] | null> {
  const [campaign] = await tx.$queryRaw<{ several: boolean }[]>`SELECT number_mode IS NOT NULL AS several FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  if (!campaign?.several) return null;
  const rows = await tx.$queryRaw<{ id: string | null; people: number }[]>`
    SELECT (CASE WHEN r.status IN ('pending','held') THEN r.whatsapp_config_id ELSE ${personNumberSql} END)::text AS id, count(*)::int AS people
    FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status = ANY(${[...statuses]}::text[])
      AND r.outcome_uncertain_at IS NULL
    GROUP BY 1 ORDER BY 1`;
  // Whoever waits has a number (see above): never another one instead.
  if (rows.some((row) => row.id === null)) throw new Error('Campaign number missing');
  return rows as { id: string; people: number }[];
}
