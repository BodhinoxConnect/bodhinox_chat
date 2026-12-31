// The channels a report may be asked about: one check for every report that takes a WhatsApp number (?number=), an Instagram
// account (?account=) or a website widget (?widget=), and the list of numbers for the filter. The member's role and channel list
// decide (memberChannelListedSql); reports hold counts, so a role with Reports and without Chats keeps its filters. Only the
// member's own access is read, never whether the id exists: a limited member gets the
// same 403 for every id that is not theirs, everyone else the empty report of an id that matches nothing. Without a member (the
// worker) nothing is limited. Runs in the caller's tenant transaction.
import { Prisma } from '@prisma/client';

import { ForbiddenError } from '@/lib/auth/errors';
import { everyNumberSql } from '@/lib/broadcasts/several-numbers';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { memberChannelListedSql, SESSION_ROLE_SQL, SESSION_USER_SQL } from '@/lib/inbox/inbox-scope';
import { parseInstagramAccountFilter } from '@/lib/instagram/account-filter';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type ReportChannel = 'whatsapp' | 'instagram' | 'webchat';

/** SQL boolean: the member of this transaction may use the channel with this id (website chat: every widget together). */
export function channelUsableSql(accountId: string, channel: ReportChannel, id: Prisma.Sql): Prisma.Sql {
  const only = (of: ReportChannel) => (channel === of ? id : Prisma.sql`NULL`);
  return Prisma.sql`EXISTS (SELECT 1 FROM (SELECT ${accountId}::uuid AS account_id, ${channel}::text AS channel,
      ${only('whatsapp')}::uuid AS whatsapp_config_id, ${only('instagram')}::uuid AS instagram_account_id, NULL::uuid AS messenger_page_id) uc
    WHERE ${Prisma.raw(memberChannelListedSql('uc'))})`;
}

/** SQL array, read once per query: the WhatsApp numbers on the channel list of the member of this transaction. */
export const GRANTED_NUMBERS = Prisma.raw(`ARRAY(SELECT g.whatsapp_config_id FROM member_channel_grants g
  WHERE g.account_id=app_account_id() AND g.user_id=${SESSION_USER_SQL} AND g.whatsapp_config_id IS NOT NULL)`);

/**
 * SQL boolean: the member may see the figures of the row of `broadcasts` named by its id. A campaign without a number (from
 * before numbers were kept) is for everybody. An Instagram campaign has no account of its own: its recipients' chats decide,
 * and one without any is for everybody too. One with several numbers (backlog 74) is for members who may use all of them.
 * A member without a channel list is asked nothing per campaign: reading the people of each one is what costs.
 */
export function campaignUsableSql(accountId: string): Prisma.Sql {
  const chat = Prisma.sql`SELECT 1 FROM broadcast_recipients cr JOIN conversations cc ON cc.account_id=cr.account_id AND cc.id=cr.conversation_id
    WHERE cr.account_id=${accountId}::uuid AND cr.broadcast_id=broadcasts.id`;
  return Prisma.sql`(CASE WHEN NOT ${memberLimitedSql(accountId)} THEN true WHEN broadcasts.channel='instagram'
    THEN EXISTS (${chat} AND ${Prisma.raw(memberChannelListedSql('cc'))}) OR NOT EXISTS (${chat})
    ELSE ${everyNumberSql('broadcasts', (id) => Prisma.sql`${id} IS NULL OR ${id} = ANY(${GRANTED_NUMBERS})`)} END)`;
}

/** SQL boolean: the campaign with this id is one whose figures the member may see. `id` names no column of a table called broadcasts. */
export function campaignIdUsableSql(accountId: string, id: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM broadcasts WHERE broadcasts.account_id=${accountId}::uuid AND broadcasts.id=${id} AND ${campaignUsableSql(accountId)})`;
}

/** The same in the caller's transaction, for a read of one campaign: false is answered like an unknown campaign. */
export async function campaignUsable(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ usable: boolean }[]>(Prisma.sql`SELECT ${campaignIdUsableSql(accountId, Prisma.sql`${broadcastId}::uuid`)} AS usable`);
  return row?.usable === true;
}

/** SQL boolean: the member of this transaction may use some channels only (an agent or viewer with a list). */
export const memberLimitedSql = (accountId: string) => Prisma.sql`(${Prisma.raw(SESSION_ROLE_SQL)} IN ('agent','viewer')
  AND EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id=${accountId}::uuid AND s.user_id=${Prisma.raw(SESSION_USER_SQL)}))`;

/** Refuses (403) a channel the member may not use. `id` is a checked UUID; null asks about every channel. */
export async function assertChannelUsable(tx: TenantTransaction, accountId: string, channel: ReportChannel, id: string | null): Promise<void> {
  if (!id) return;
  const [row] = await tx.$queryRaw<{ usable: boolean }[]>(Prisma.sql`SELECT ${channelUsableSql(accountId, channel, Prisma.sql`${id}`)} AS usable`);
  if (!row?.usable) throw new ForbiddenError(channel === 'whatsapp' ? 'No access to this number' : 'No access to this channel');
}

/** The check for a report's query. An id that is not a UUID is left to the report, which refuses or ignores it. */
export async function assertReportChannels(tx: TenantTransaction, accountId: string, params: URLSearchParams): Promise<void> {
  const id = (key: string) => { const value = params.get(key); return value && UUID.test(value) ? value : null; };
  await assertChannelUsable(tx, accountId, 'whatsapp', id('number'));
  await assertChannelUsable(tx, accountId, 'instagram', parseInstagramAccountFilter(params.get('account')));
  await assertChannelUsable(tx, accountId, 'webchat', id('widget'));
}

/** The ids of the workspace's Instagram accounts the member may use, for the account filter of the Instagram reports. */
export async function usableInstagramAccounts(member: TenantContext): Promise<ReadonlySet<string>> {
  const rows = await withTenant(member, (tx) => tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT i.id::text AS id FROM instagram_accounts i
    WHERE i.account_id=${member.accountId}::uuid AND ${channelUsableSql(member.accountId, 'instagram', Prisma.sql`i.id`)}`));
  return new Set(rows.map((row) => row.id));
}

export interface ReportNumber {
  id: string;
  label: string | null;
  isDefault: boolean;
  /** The one number a limited member may use, in a workspace with more: the filter still has a choice to offer. */
  oneOfSeveral?: true;
}

/** The numbers for a report's filter: those the member may use, by id and display name only. */
export async function reportNumbers(tx: TenantTransaction, accountId: string): Promise<ReportNumber[]> {
  const rows = await tx.$queryRaw<(ReportNumber & { several?: boolean })[]>(Prisma.sql`
    SELECT n.id, n.display_name AS label, n.is_default AS "isDefault",
      (SELECT count(*) FROM whatsapp_config a WHERE a.account_id=${accountId}::uuid) > 1 AS several
    FROM whatsapp_config n
    WHERE n.account_id=${accountId}::uuid AND ${channelUsableSql(accountId, 'whatsapp', Prisma.sql`n.id`)}
    ORDER BY n.is_default DESC, n.created_at, n.id LIMIT 50`);
  return rows.map(({ several, ...number }) => (several && rows.length === 1 ? { ...number, oneOfSeveral: true } : number));
}
