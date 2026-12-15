/**
 * Who rings for an incoming call in the inbox (v2.0-b; v2.0-h extends it). When the conversation's assignee
 * may take calls on the number and is online, only the assignee rings; otherwise every member who may take
 * calls on the number and has a tab open rings. The bell notifications of v2.0-a are separate and unchanged.
 */
import { Prisma } from '@prisma/client';

/** Presence older than this does not count as online (the app heartbeats well inside it). */
export const PRESENCE_FRESH_SECONDS = 75;

export function ringsFor(input: { userId: string; assigneeId: string | null; assigneeReady: boolean }): boolean {
  return !input.assigneeReady || input.assigneeId === input.userId;
}

/**
 * SQL boolean: the conversation's assignee (column `${alias}.assigned_agent_id`) may take calls on the call's
 * number (`${callAlias}.whatsapp_config_id`) and is online. Aliases are code constants, never input.
 */
export function assigneeReadySql(alias: string, callAlias: string): Prisma.Sql {
  const conv = Prisma.raw(alias);
  const call = Prisma.raw(callAlias);
  return Prisma.sql`(${conv}.assigned_agent_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM account_memberships am
    JOIN member_presence mp ON mp.account_id = am.account_id AND mp.user_id = am.user_id
    WHERE am.account_id = ${call}.account_id AND am.user_id = ${conv}.assigned_agent_id
      AND am.role IN ('owner', 'admin', 'agent')
      AND (am.role = 'owner' OR NOT EXISTS (SELECT 1 FROM role_permission_restrictions r
        WHERE r.account_id = am.account_id AND r.role = am.role AND r.permission = 'calls.use'))
      AND member_channel_allows(am.account_id, am.user_id, am.role, 'whatsapp', ${call}.whatsapp_config_id, NULL)
      AND mp.status = 'online'
      AND mp.last_seen_at > now() - make_interval(secs => ${PRESENCE_FRESH_SECONDS}::int)))`;
}
