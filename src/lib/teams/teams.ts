import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';

/**
 * Teams: named groups of workspace members. Used as a routing target
 * (routing_rules assign_to {mode:'team'}: round robin over the team's
 * eligible members) and as the inbox "My team" filter.
 *
 * Every member can list teams; only admins and owners change them (route
 * check plus RLS admin write). A member who leaves the workspace leaves every
 * team (membership foreign key cascade). Changes are audit-logged.
 *
 * Leads (v3.2-b, team_members.is_lead): agents who also see the chats and figures of the team while the workspace shows
 * agents only their own chats (agent_visibility 'assigned', src/lib/inbox/inbox-scope.ts). In the two older settings a
 * lead mark changes nothing. Only a member whose stored role is agent counts as a lead; another role ends the mark (clearLeadMarks).
 */

/**
 * Exactly `true`, web and worker, off by default. Off: no lead can be named and the chat setting 'assigned' cannot be saved. What
 * is already saved keeps working, so turning it off never opens a chat to anyone.
 */
export function teamLeadsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.TEAM_LEADS_ENABLED === 'true';
}

export const MAX_TEAMS = 50;
export const MAX_TEAM_MEMBERS = 200;
export const MAX_TEAM_NAME = 80;

export interface Team {
  id: string;
  name: string;
  member_ids: string[];
  /** The members who lead the team now. */
  lead_ids: string[];
  created_at: string;
}

export interface TeamInput {
  name?: string;
  member_ids?: string[];
  /** Replaces the leads; left out, the leads who stay members stay leads. */
  lead_ids?: string[];
}

export type TeamErrorCode = 'invalid_name' | 'invalid_members' | 'invalid_leads' | 'unknown_member' | 'duplicate_name' | 'limit' | 'not_found';

export class TeamError extends Error {
  constructor(readonly code: TeamErrorCode, readonly status: 400 | 404 | 409 = 400) {
    super(code);
    this.name = 'TeamError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

function idList(value: unknown, code: TeamErrorCode): string[] {
  if (!Array.isArray(value) || value.length > MAX_TEAM_MEMBERS || !value.every(isUuid)) throw new TeamError(code);
  return [...new Set(value.map((id) => id.toLowerCase()))];
}

/** Validates a create (`partial=false`: name required) or update body. While the switch is off `lead_ids` may only be empty, which takes every mark away. */
export function parseTeamInput(body: unknown, partial: boolean): TeamInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TeamError('invalid_name');
  const value = body as Record<string, unknown>;
  const leads = teamLeadsEnabled() || (Array.isArray(value.lead_ids) && !value.lead_ids.length);
  if (Object.keys(value).some((key) => key !== 'name' && key !== 'member_ids' && !(key === 'lead_ids' && leads))) throw new TeamError('invalid_name');
  const out: TeamInput = {};
  if (value.name !== undefined || !partial) {
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    if (!name || name.length > MAX_TEAM_NAME) throw new TeamError('invalid_name');
    out.name = name;
  }
  if (value.member_ids !== undefined) out.member_ids = idList(value.member_ids, 'invalid_members');
  if (value.lead_ids !== undefined) out.lead_ids = idList(value.lead_ids, 'invalid_leads');
  return out;
}

type TeamRow = { id: string; name: string; member_ids: string[] | null; lead_ids: string[] | null; created_at: Date };

const toTeam = (row: TeamRow): Team => ({
  id: row.id,
  name: row.name,
  member_ids: row.member_ids ?? [],
  lead_ids: row.lead_ids ?? [],
  created_at: row.created_at.toISOString(),
});

async function selectTeams(tx: TenantTransaction, accountId: string, id?: string): Promise<Team[]> {
  const rows = await tx.$queryRaw<TeamRow[]>`SELECT t.id::text AS id,t.name,t.created_at,
      COALESCE(array_agg(m.user_id::text ORDER BY m.user_id) FILTER (WHERE m.user_id IS NOT NULL),'{}') AS member_ids,
      COALESCE(array_agg(m.user_id::text ORDER BY m.user_id) FILTER (WHERE m.is_lead AND am.role='agent'),'{}') AS lead_ids
    FROM teams t LEFT JOIN team_members m ON m.account_id=t.account_id AND m.team_id=t.id
    LEFT JOIN account_memberships am ON am.account_id=m.account_id AND am.user_id=m.user_id
    WHERE t.account_id=${accountId}::uuid AND (${id ?? null}::uuid IS NULL OR t.id=${id ?? null}::uuid)
    GROUP BY t.id ORDER BY lower(t.name),t.id`;
  return rows.map(toTeam);
}

/** Members of one team, in a stable order (the round-robin list). Empty when the team is gone. */
export async function teamMemberIds(tx: TenantTransaction, accountId: string, teamId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text AS user_id FROM team_members
    WHERE account_id=${accountId}::uuid AND team_id=${teamId}::uuid ORDER BY user_id LIMIT ${MAX_TEAM_MEMBERS}`;
  return rows.map((row) => row.user_id.toLowerCase());
}

export async function teamExists(tx: TenantTransaction, accountId: string, teamId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM teams
    WHERE account_id=${accountId}::uuid AND id=${teamId}::uuid`;
  return rows.length > 0;
}

async function assertMembers(tx: TenantTransaction, accountId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const rows = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM account_memberships
    WHERE account_id=${accountId}::uuid AND user_id=ANY(${ids}::uuid[])`;
  if (rows[0]?.n !== ids.length) throw new TeamError('unknown_member');
}

async function assertNameFree(tx: TenantTransaction, accountId: string, name: string, exceptId?: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM teams
    WHERE account_id=${accountId}::uuid AND lower(btrim(name))=lower(btrim(${name}))
      AND (${exceptId ?? null}::uuid IS NULL OR id<>${exceptId ?? null}::uuid)`;
  if (rows.length) throw new TeamError('duplicate_name', 409);
}

const lock = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`teams:${accountId}`}, 0))`;

async function replaceMembers(tx: TenantTransaction, accountId: string, teamId: string, ids: string[]): Promise<void> {
  await tx.$executeRaw`DELETE FROM team_members WHERE account_id=${accountId}::uuid AND team_id=${teamId}::uuid
    AND NOT (user_id=ANY(${ids}::uuid[]))`;
  if (ids.length)
    await tx.$executeRaw`INSERT INTO team_members(account_id,team_id,user_id)
      SELECT ${accountId}::uuid,${teamId}::uuid,u FROM unnest(${ids}::uuid[]) AS u ON CONFLICT DO NOTHING`;
}

/** Sets the leads of a team whose members are already saved. Each must be a member of it with the stored role agent. */
async function replaceLeads(tx: TenantTransaction, accountId: string, teamId: string, ids: string[]): Promise<void> {
  const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM team_members m
    JOIN account_memberships am ON am.account_id=m.account_id AND am.user_id=m.user_id
    WHERE m.account_id=${accountId}::uuid AND m.team_id=${teamId}::uuid AND m.user_id=ANY(${ids}::uuid[]) AND am.role='agent'`;
  if (n !== ids.length) throw new TeamError('invalid_leads');
  await tx.$executeRaw`UPDATE team_members SET is_lead = (user_id=ANY(${ids}::uuid[]))
    WHERE account_id=${accountId}::uuid AND team_id=${teamId}::uuid AND is_lead <> (user_id=ANY(${ids}::uuid[]))`;
}

/**
 * Takes the lead mark from every member of the workspace whose stored role is not agent, after a role change and before one
 * (the sign-in database role, which saves that, may not write teams). The mark counts for nobody but an agent, so a failure
 * opens no chat and is only logged; without this, a member who is made an agent again would be a lead again unseen. The call
 * before a change takes what an earlier failure, or a team saved at the same moment, left behind. One audit row per team.
 */
export async function clearLeadMarks(tenant: { accountId: string; userId?: string }): Promise<void> {
  try {
    await withTenant({ accountId: tenant.accountId, userId: tenant.userId, role: 'admin' }, (tx) => tx.$executeRaw`
      WITH cleared AS (
        UPDATE team_members t SET is_lead=false WHERE t.account_id=${tenant.accountId}::uuid AND t.is_lead AND NOT EXISTS (
          SELECT 1 FROM account_memberships am WHERE am.account_id=t.account_id AND am.user_id=t.user_id AND am.role='agent')
        RETURNING t.team_id)
      INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      SELECT ${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,'team.updated',team_id::text,jsonb_build_object('leads_cleared',count(*))
      FROM cleared GROUP BY team_id`);
  } catch (error) {
    console.error('[teams] lead marks not cleared', tenant.accountId, error instanceof Error ? error.name : 'unknown');
  }
}

const audit = (tx: TenantTransaction, tenant: TenantContext, action: string, teamId: string, metadata: Record<string, unknown>) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${tenant.accountId}::uuid,${tenant.userId ?? null}::uuid,${action},${teamId},${JSON.stringify(metadata)}::jsonb)`;

export async function listTeams(tenant: TenantContext): Promise<Team[]> {
  return withTenant(tenant, (tx) => selectTeams(tx, tenant.accountId));
}

export async function createTeam(tenant: TenantContext, input: TeamInput): Promise<Team> {
  return withTenant(tenant, async (tx) => {
    await lock(tx, tenant.accountId);
    const count = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM teams WHERE account_id=${tenant.accountId}::uuid`;
    if ((count[0]?.n ?? 0) >= MAX_TEAMS) throw new TeamError('limit', 409);
    const name = (input.name ?? '').trim();
    await assertNameFree(tx, tenant.accountId, name);
    const members = input.member_ids ?? [];
    await assertMembers(tx, tenant.accountId, members);
    const rows = await tx.$queryRaw<{ id: string }[]>`INSERT INTO teams(account_id,name)
      VALUES(${tenant.accountId}::uuid,${name}) RETURNING id::text AS id`;
    const id = rows[0].id;
    await replaceMembers(tx, tenant.accountId, id, members);
    if (input.lead_ids?.length) await replaceLeads(tx, tenant.accountId, id, input.lead_ids);
    await audit(tx, tenant, 'team.created', id, { members: members.length, ...(input.lead_ids?.length ? { leads: input.lead_ids.length } : {}) });
    return (await selectTeams(tx, tenant.accountId, id))[0];
  });
}

export async function updateTeam(tenant: TenantContext, id: string, input: TeamInput): Promise<Team> {
  if (!isUuid(id)) throw new TeamError('not_found', 404);
  return withTenant(tenant, async (tx) => {
    await lock(tx, tenant.accountId);
    if (!(await teamExists(tx, tenant.accountId, id))) throw new TeamError('not_found', 404);
    if (input.name !== undefined) {
      await assertNameFree(tx, tenant.accountId, input.name, id);
      await tx.$executeRaw`UPDATE teams SET name=${input.name.trim()} WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid`;
    }
    if (input.member_ids !== undefined) {
      await assertMembers(tx, tenant.accountId, input.member_ids);
      await replaceMembers(tx, tenant.accountId, id, input.member_ids);
    }
    if (input.lead_ids !== undefined) await replaceLeads(tx, tenant.accountId, id, input.lead_ids);
    await audit(tx, tenant, 'team.updated', id, {
      renamed: input.name !== undefined,
      ...(input.member_ids !== undefined ? { members: input.member_ids.length } : {}),
      ...(input.lead_ids !== undefined ? { leads: input.lead_ids.length } : {}),
    });
    return (await selectTeams(tx, tenant.accountId, id))[0];
  });
}

/** Deletes the team and its memberships; routing rules that named it match nobody until edited. */
export async function deleteTeam(tenant: TenantContext, id: string): Promise<void> {
  if (!isUuid(id)) throw new TeamError('not_found', 404);
  await withTenant(tenant, async (tx) => {
    // v3.0-c: the team's own working hours go with it (no foreign key).
    await tx.$executeRaw`DELETE FROM working_hours_overrides WHERE account_id=${tenant.accountId}::uuid AND scope_type='team' AND scope_id=${id}::uuid`;
    const deleted = await tx.$executeRaw`DELETE FROM teams WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid`;
    if (!deleted) throw new TeamError('not_found', 404);
    await audit(tx, tenant, 'team.deleted', id, {});
  });
}
