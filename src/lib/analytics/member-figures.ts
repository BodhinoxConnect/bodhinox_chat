// v3.2-b: whose figures a member may see in the reports. While the workspace shows agents only their own chats
// (agent_visibility 'assigned'), an agent or viewer gets their own figures and a team lead those of the teams they lead.
// Owners, admins, the worker and every workspace with one of the two older settings get everybody's, as before.
import { Prisma } from '@prisma/client';
import type { AccountRole } from '@/lib/auth/roles';

/**
 * SQL boolean: the figures of member `userSql` (trusted SQL) are for the member of the current tenant transaction, at the
 * reports level of a custom role, or for `reader` (a job that runs for a member).
 */
export function memberFiguresVisible(userSql: string, reader?: { userId: string; role: AccountRole }): Prisma.Sql {
  const user = Prisma.raw(userSql);
  const me = reader ? Prisma.sql`${reader.userId}::uuid` : Prisma.raw('app_user_id()');
  const role = reader ? Prisma.sql`${reader.role}::text` : Prisma.raw("COALESCE(current_setting('app.account_role', true), '')");
  return Prisma.sql`(${role} NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM workspace_inbox_settings mfs
      WHERE mfs.account_id = app_account_id() AND mfs.agent_visibility = 'assigned')
    OR ${user} = ${me}
    OR ${user} IN (SELECT theirs.user_id FROM team_members mine
      JOIN account_memberships lead ON lead.account_id = mine.account_id AND lead.user_id = mine.user_id AND lead.role = 'agent'
      JOIN team_members theirs ON theirs.account_id = mine.account_id AND theirs.team_id = mine.team_id
      WHERE mine.account_id = app_account_id() AND mine.user_id = ${me} AND mine.is_lead))`;
}
