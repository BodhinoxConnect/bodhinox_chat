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
import { FINAL_RECIPIENT_CODES } from '@/lib/whatsapp/send-refusal-codes';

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
/** The same as a filter of the data client; null without numbers. A person without a number of their own has the campaign's, `mainId`. */
export const notOnFilter = (numberIds: readonly string[], mainId: string | null = null): string | null =>
  numberIds.length ? `${mainId && numberIds.includes(mainId) ? '' : 'whatsapp_config_id.is.null,'}and(${numberIds.map((id) => `whatsapp_config_id.neq.${id}`).join(',')})` : null;

/**
 * SQL boolean over the row `alias` of broadcasts: `usable` holds for every number its people have. With one number, or nobody left
 * in it, the campaign's decides, as always. Who may see a campaign's figures goes by this (usable-channels, failures).
 */
export function everyNumberSql(alias: string, usable: (id: Prisma.Sql) => Prisma.Sql): Prisma.Sql {
  const b = Prisma.raw(alias);
  const people = Prisma.sql`FROM broadcast_recipients pn WHERE pn.account_id=${b}.account_id AND pn.broadcast_id=${b}.id`;
  // Stops at the first person on another number; `usable` is asked per person, so callers give it a list that is read once.
  return Prisma.sql`(CASE WHEN ${b}.number_mode IS NULL OR NOT EXISTS (SELECT 1 ${people}) THEN ${usable(Prisma.sql`${b}.whatsapp_config_id`)}
    ELSE NOT EXISTS (SELECT 1 ${people} AND (${usable(Prisma.sql`COALESCE(pn.whatsapp_config_id, ${b}.whatsapp_config_id)`)}) IS NOT TRUE) END)`;
}

/**
 * The numbers people in these statuses have, with how many; null for a campaign with one number. An unclear send does not count,
 * nor one Meta refused for good: nobody sends to them again (RETRYABLE_RECIPIENT_FILTER).
 */
export async function numbersInUse(tx: TenantTransaction, accountId: string, broadcastId: string, statuses: readonly string[]):
  Promise<{ id: string; people: number }[] | null> {
  const [campaign] = await tx.$queryRaw<{ several: boolean }[]>`SELECT number_mode IS NOT NULL AS several FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  if (!campaign?.several) return null;
  const rows = await tx.$queryRaw<{ id: string | null; people: number }[]>`
    SELECT (CASE WHEN r.status IN ('pending','held') THEN r.whatsapp_config_id ELSE ${personNumberSql} END)::text AS id, count(*)::int AS people
    FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status = ANY(${[...statuses]}::text[])
      AND r.outcome_uncertain_at IS NULL AND (r.error_code IS NULL OR r.error_code NOT IN (${Prisma.join([...FINAL_RECIPIENT_CODES])}))
    GROUP BY 1 ORDER BY 1`;
  // Whoever waits has a number (see above): never another one instead.
  if (rows.some((row) => row.id === null)) throw new Error('Campaign number missing');
  return rows as { id: string; people: number }[];
}

/** People of a sending campaign with several numbers wait, and no job other than `jobId` goes on with them. */
export async function waitsWithoutPass(tx: TenantTransaction, accountId: string, broadcastId: string, jobId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM broadcasts b
    WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid AND b.status='sending' AND b.number_mode IS NOT NULL
      AND EXISTS (SELECT 1 FROM broadcast_recipients r WHERE r.account_id=b.account_id AND r.broadcast_id=b.id AND r.status='pending')
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=b.account_id AND j.type='broadcast.dispatch' AND j.status IN ('pending','running')
        AND j.id<>${jobId}::uuid AND j.payload->>'broadcastId'=${broadcastId} AND j.payload->>'scope' IS DISTINCT FROM 'failed')`;
  return rows.length > 0;
}

/**
 * The failed people of a campaign with several numbers that "Retry failed" can try, and the numbers it leaves out because they
 * cannot send (disconnected, or Meta refuses their access). Null with one number; with none that works nothing is left out, and
 * the retry is refused as with one number. `allowed`: the only numbers a limited member who asked may use; people of every
 * other one are left out as well, also when it works again since.
 */
export async function numbersToRetry(tx: TenantTransaction, accountId: string, broadcastId: string, allowed?: readonly string[]):
  Promise<{ all: string[]; out: string[]; skipped: number } | null> {
  const failed = await numbersInUse(tx, accountId, broadcastId, ['failed']);
  if (!failed) return null;
  const numbers = failed.filter((n) => !allowed || allowed.includes(n.id));
  const working = new Set((await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM whatsapp_config WHERE account_id=${accountId}::uuid
    AND id = ANY(${numbers.map((n) => n.id)}::uuid[]) AND NOT (status='disconnected' AND COALESCE(access_token,'')='') AND health_error IS DISTINCT FROM 'token'`).map((row) => row.id));
  const out = working.size ? numbers.filter((n) => !working.has(n.id)) : [];
  return { all: numbers.map((n) => n.id).filter((id) => !out.some((n) => n.id === id)), out: [...out, ...failed.filter((n) => !numbers.includes(n))].map((n) => n.id), skipped: out.reduce((sum, n) => sum + n.people, 0) };
}
