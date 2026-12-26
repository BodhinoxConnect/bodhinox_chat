/**
 * Who rings for an incoming call in the inbox (v2.0-b; v2.0-h extends it). When the conversation's assignee
 * may take calls on the number and is online, only the assignee rings; otherwise every member who may take
 * calls on the number and has a tab open rings. A call sent to teammates (ring_user_ids, v2.0-h) rings only for them while
 * one of them can take it, and falls back to the rule above when none can, so it is not lost. The bell notifications of v2.0-a are separate and unchanged.
 *
 * fix-j: ringing for the target alone needs their browser to acknowledge it: their own calls poll renews their presence
 * (listActiveCalls), and once they have been the target for 15 s without a renewal in the last 15 s, the next rule applies.
 * The app's own presence heartbeat (every 30 s, presence-heartbeat.tsx) renews the same column, so it counts too: a visible
 * tab that heartbeats but does not poll for calls (loaded before the calling build, or in the 5-minute recheck after calling
 * was off) makes the call switch between ringing for its member alone and for everyone until that tab is reloaded.
 *
 * A03 (233), with INBOX_TEAM_TOOLS_ENABLED and the workspace setting route_to_contact_owner: while nobody has the chat, the
 * owner of the calling contact takes the assignee's place, with the same checks. A call assigns nothing.
 */
import { Prisma } from '@prisma/client';
import { teamToolsEnabled } from '@/lib/inbox/team-tools';
import { RING_ACK_SECONDS } from './limits';

/** Presence older than this does not count as online (the app heartbeats well inside it). */
export const PRESENCE_FRESH_SECONDS = 75;

export function ringsFor(input: {
  userId: string; assigneeId: string | null; assigneeReady: boolean;
  /** v2.0-h: who the call was sent to, and whether one of them can take it now. */
  ringUserIds?: string[] | null; redirectReady?: boolean;
}): boolean {
  if (input.redirectReady && input.ringUserIds?.length) return input.ringUserIds.includes(input.userId);
  return !input.assigneeReady || input.assigneeId === input.userId;
}

/**
 * SQL boolean: the member (a SQL expression for the user id) may take calls on the call's number: agent and up, calls.use
 * not restricted for the role, access to the number; with `online` also online now, and with `ackSince` (a timestamptz
 * expression: when the call began ringing only for them) also acknowledged by their browser once the grace is over.
 * The alias is a code constant, never input, and the expressions must not use the aliases el_am or el_mp.
 */
export function eligibleMemberSql(userIdSql: Prisma.Sql, callAlias: string, opts: { online: boolean; ackSince?: Prisma.Sql }): Prisma.Sql {
  const call = Prisma.raw(callAlias);
  const acknowledged = opts.ackSince ? Prisma.sql`
      AND (${opts.ackSince} > now() - make_interval(secs => ${RING_ACK_SECONDS}::int)
        OR el_mp.last_seen_at > now() - make_interval(secs => ${RING_ACK_SECONDS}::int))` : Prisma.empty;
  return Prisma.sql`EXISTS (
    SELECT 1 FROM account_memberships el_am
    ${opts.online ? Prisma.sql`JOIN member_presence el_mp ON el_mp.account_id = el_am.account_id AND el_mp.user_id = el_am.user_id
      AND el_mp.status = 'online' AND el_mp.last_seen_at > now() - make_interval(secs => ${PRESENCE_FRESH_SECONDS}::int)${acknowledged}` : Prisma.empty}
    WHERE el_am.account_id = ${call}.account_id AND el_am.user_id = ${userIdSql}
      AND el_am.role IN ('owner', 'admin', 'agent')
      AND NOT member_feature_blocked(el_am.account_id, el_am.user_id, el_am.role, 'calls.use')
      AND member_channel_allows(el_am.account_id, el_am.user_id, el_am.role, 'whatsapp', ${call}.whatsapp_config_id, NULL))`;
}

/** SQL boolean (v2.0-h): the call was sent to someone who can take it now. Sending it sets updated_at, which starts the grace. */
export function redirectReadySql(callAlias: string): Prisma.Sql {
  const call = Prisma.raw(callAlias);
  return Prisma.sql`(${call}.ring_user_ids IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(${call}.ring_user_ids) AS sent_to(id)
    WHERE ${eligibleMemberSql(Prisma.sql`sent_to.id`, callAlias, { online: true, ackSince: Prisma.sql`${call}.updated_at` })}))`;
}

/**
 * SQL uuid: the member a call rings first: the conversation's assignee (column `${alias}.assigned_agent_id`), else the owner of
 * the call's contact where the workspace sends new chats to owners (A03). Aliases are code constants, never input.
 */
export function firstRingSql(alias: string, callAlias: string): Prisma.Sql {
  const assignee = Prisma.raw(`${alias}.assigned_agent_id`);
  if (!teamToolsEnabled()) return Prisma.sql`${assignee}`;
  const call = Prisma.raw(callAlias);
  return Prisma.sql`COALESCE(${assignee}, (SELECT fr_ct.owner_id FROM contacts fr_ct
    JOIN workspace_inbox_settings fr_s ON fr_s.account_id = fr_ct.account_id AND fr_s.route_to_contact_owner
    WHERE fr_ct.account_id = ${call}.account_id AND fr_ct.id = ${call}.contact_id))`;
}

/** SQL boolean: that member (firstRingSql) may take calls on the call's number (`${callAlias}.whatsapp_config_id`) and is online. */
export function assigneeReadySql(alias: string, callAlias: string): Prisma.Sql {
  const call = Prisma.raw(callAlias);
  const member = firstRingSql(alias, callAlias);
  return Prisma.sql`(${member} IS NOT NULL
    AND ${eligibleMemberSql(member, callAlias, { online: true, ackSince: Prisma.sql`${call}.started_at` })})`;
}
