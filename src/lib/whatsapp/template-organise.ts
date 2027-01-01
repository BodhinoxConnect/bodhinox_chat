/**
 * Tidying templates (v3.1-d, TEMPLATE_ORGANISE_ENABLED): bulk archive, bulk delete and team limits, for owners and admins.
 * The routes check the role; forced RLS checks it again on every write. Everything runs inside withTenant.
 *
 * Archive only hides a template from members' lists; what already uses it keeps sending. A delete is refused while a
 * scheduled, sending or paused campaign uses the template. Otherwise the row is marked and one job per request is queued in
 * the same transaction (template-delete-job.ts calls Meta), so an acknowledged delete always has its job.
 */
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import type { MessageTemplate } from '@/types';
import { pickTemplateRow } from './template-body';

/** The job that deletes one marked template (template-delete-job.ts runs it). */
export const TEMPLATE_DELETE_JOB = 'whatsapp.template_delete';

export const ORGANISE_LIMITS = { ids: 100, teams: 20, bodyBytes: 16_384, hidden: 500 } as const;

export type Member = Required<Pick<TenantContext, 'accountId' | 'userId'>> & Pick<TenantContext, 'role'>;

export interface TemplateUsage {
  flows: number;
  automations: number;
  sequences: number;
  /** API campaigns that still take recipients. They never end, so they are listed, not refused. */
  apiCampaigns: number;
  /** Campaigns that are scheduled, sending or paused: a delete is refused while there is one. */
  blocking: number;
}
/** Settings that send a template by themselves, as the delete dialog names them. */
export type TemplatePlace = 'store' | 'appointments' | 'payments' | 'leads' | 'hooks' | 'calls' | 'ai_agents' | 'login_code';
export interface TemplateUse extends TemplateUsage { places: TemplatePlace[] }
export type OrganiseResult = 'done' | 'not_found' | 'queued' | 'refused_in_use';
export interface OrganiseOutcome { id: string; result: OrganiseResult }

/** A team id that is not a team of this workspace. */
export class UnknownTeamError extends Error {
  constructor() {
    super('unknown_team');
    this.name = 'UnknownTeamError';
  }
}

interface TemplateKey { id: string; name: string; language: string | null }
type UseKind = keyof TemplateUsage;

/**
 * What uses each template: flows (their published version), automations and sequences, switched on or not (archived flows and
 * sequences left out), because one that is paused now would find the template gone when it is resumed; and campaigns, drafts left out:
 * a draft sends nothing until a member picks its template again. Each flow, rule, sequence or campaign counts once, for the
 * copy its send would pick (attribute).
 */
export async function templateUsage(tx: TenantTransaction, accountId: string, rows: readonly TemplateKey[]): Promise<Record<string, TemplateUsage>> {
  const usage: Record<string, TemplateUsage> = Object.fromEntries(
    rows.map((row) => [row.id, { flows: 0, automations: 0, sequences: 0, apiCampaigns: 0, blocking: 0 }]));
  if (!rows.length) return usage;
  const names = [...new Set(rows.map((row) => row.name))];
  const uses = await tx.$queryRaw<{ kind: UseKind; id: string; template: string; language: string | null }[]>(Prisma.sql`
    SELECT DISTINCT kind, id, template, language FROM (
      SELECT 'flows' AS kind, f.id::text AS id, btrim(e.node->'config'->>'template_name') AS template, e.node->'config'->>'language' AS language
      FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id, jsonb_array_elements(v.nodes) AS e(node)
      WHERE f.account_id=${accountId}::uuid AND f.status<>'archived' AND e.node->>'node_type'='send_template'
      UNION ALL
      SELECT 'automations', a.id::text, btrim(s.step_config->>'template_name'), s.step_config->>'language'
      FROM automations a JOIN automation_steps s ON s.account_id=a.account_id AND s.automation_id=a.id
      WHERE a.account_id=${accountId}::uuid AND s.step_type='send_template'
      UNION ALL
      SELECT 'sequences', q.id::text, btrim(m.template_name), m.template_language
      FROM sequences q JOIN sequence_messages m ON m.account_id=q.account_id AND m.sequence_id=q.id
      WHERE q.account_id=${accountId}::uuid AND q.status<>'archived'
      UNION ALL
      SELECT 'apiCampaigns', b.id::text, b.template_name, b.template_language
      FROM broadcasts b
      WHERE b.account_id=${accountId}::uuid AND b.channel='whatsapp' AND b.kind='api' AND b.status='sent'
      UNION ALL
      SELECT 'blocking', b.id::text, b.template_name, b.template_language
      FROM broadcasts b
      WHERE b.account_id=${accountId}::uuid AND b.channel='whatsapp' AND b.status IN ('scheduled','sending','paused')
      UNION ALL
      SELECT 'blocking', b.id::text, v.template_name, v.template_language
      FROM broadcasts b JOIN broadcast_variants v ON v.account_id=b.account_id AND v.broadcast_id=b.id
      WHERE b.account_id=${accountId}::uuid AND b.channel='whatsapp' AND b.status IN ('scheduled','sending','paused')
    ) u WHERE template = ANY(${names}::text[])`);
  const seen = new Set<string>();
  for (const { use, id } of attribute(await copiesOf(tx, accountId, names), uses)) {
    const key = `${id}:${use.kind}:${use.id}`;
    if (!usage[id] || seen.has(key)) continue;
    seen.add(key);
    usage[id][use.kind]++;
  }
  return usage;
}

/** Every language of the named templates, the ones not asked about too: which copy a send picks depends on all of them. */
const copiesOf = (tx: TenantTransaction, accountId: string, names: readonly string[]) => tx.$queryRaw<TemplateKey[]>`
  SELECT id::text AS id, name, language FROM message_templates WHERE account_id=${accountId}::uuid AND name = ANY(${[...names]}::text[])`;

/**
 * The copy each use sends, as the send resolves it (pickTemplateRow: 'en' reaches an 'en_US' row). A use that names no
 * language, or one no copy answers to, counts for every copy, so a delete never looks safer than it is. Pure.
 */
export function attribute<U extends { template: string; language: string | null }>(copies: readonly TemplateKey[], uses: readonly U[]): { use: U; id: string }[] {
  const byName = new Map<string, TemplateKey[]>();
  for (const copy of copies) byName.set(copy.name, [...(byName.get(copy.name) ?? []), copy]);
  return uses.flatMap((use) => {
    const named = byName.get(use.template) ?? [];
    const picked = use.language ? pickTemplateRow(named, use.language) : undefined;
    return (picked ? [picked] : named).map((copy) => ({ use, id: copy.id }));
  });
}

/** The settings that name each template, switched on or not: turning one on later would find the template gone. */
async function templatePlaces(tx: TenantTransaction, accountId: string, rows: readonly TemplateKey[]): Promise<Map<string, TemplatePlace[]>> {
  const names = [...new Set(rows.map((row) => row.name))];
  const ids = rows.map((row) => row.id);
  const named = await tx.$queryRaw<{ place: TemplatePlace; template: string; language: string | null }[]>(Prisma.sql`
    SELECT DISTINCT place, template, language FROM (
      SELECT 'store' AS place, template_name AS template, template_language AS language FROM commerce_event_rules WHERE account_id=${accountId}::uuid AND sms_template_id IS NULL
      UNION ALL
      SELECT 'store', step->>'template_name', step->>'template_language' FROM commerce_event_rules r,
        jsonb_array_elements(CASE WHEN jsonb_typeof(r.followups)='array' THEN r.followups ELSE '[]'::jsonb END) AS s(step) WHERE r.account_id=${accountId}::uuid
      UNION ALL
      SELECT 'store', checkout_template_name, checkout_template_language FROM commerce_settings WHERE account_id=${accountId}::uuid
      UNION ALL
      SELECT 'store', follow_up_template, follow_up_template_language FROM shop_products WHERE account_id=${accountId}::uuid AND follow_up_template IS NOT NULL
      UNION ALL
      SELECT 'store', template_name, language FROM order_notice_templates WHERE account_id=${accountId}::uuid
      UNION ALL
      SELECT 'store', template_name, template_language FROM order_settings WHERE account_id=${accountId}::uuid
      UNION ALL
      SELECT 'store', v.template, v.language FROM shop_marketing_settings m,
        LATERAL (VALUES (m.browse_reminder_template_name, m.browse_reminder_language), (m.winback_template_name, m.winback_language),
          (m.product_pick_template_name, m.product_pick_language)) AS v(template, language)
      WHERE m.account_id=${accountId}::uuid
      UNION ALL
      SELECT 'store', step->>'template_name', step->>'language' FROM shop_marketing_settings m,
        jsonb_array_elements(CASE WHEN jsonb_typeof(m.abandoned_cart_steps)='array' THEN m.abandoned_cart_steps ELSE '[]'::jsonb END) AS s(step)
      WHERE m.account_id=${accountId}::uuid
      UNION ALL
      SELECT 'appointments', v.template, v.language FROM appointment_settings a,
        LATERAL (VALUES (a.confirm_template_name, a.confirm_template_language), (a.reminder_template_name, a.reminder_template_language),
          (a.change_template_name, a.change_template_language), (a.feedback_template_name, a.feedback_template_language),
          (a.rebook_template_name, a.rebook_template_language)) AS v(template, language)
      WHERE a.account_id=${accountId}::uuid
      UNION ALL
      SELECT 'payments', v.template, v.language FROM payment_nudge_settings p,
        LATERAL (VALUES (p.cod_prepaid_template_name, p.cod_prepaid_template_language), (p.reminder_template_name, p.reminder_template_language)) AS v(template, language)
      WHERE p.account_id=${accountId}::uuid
      UNION ALL
      SELECT 'leads', template_name, template_language FROM meta_lead_followup_rules WHERE account_id=${accountId}::uuid
      UNION ALL
      SELECT 'leads', template_name, template_language FROM indiamart_connections WHERE account_id=${accountId}::uuid
      UNION ALL
      SELECT 'hooks', template_name, template_language FROM incoming_hooks WHERE account_id=${accountId}::uuid
      UNION ALL
      SELECT 'calls', v.template, v.language FROM whatsapp_call_settings c,
        LATERAL (VALUES (c.permission_template_name, c.permission_template_language), (c.missed_call_template_name, c.missed_call_template_language)) AS v(template, language)
      WHERE c.account_id=${accountId}::uuid
    ) u WHERE template = ANY(${names}::text[])`);
  const byId = await tx.$queryRaw<{ place: TemplatePlace; id: string }[]>(Prisma.sql`
    SELECT DISTINCT 'ai_agents' AS place, template_id::text AS id FROM ai_agent_assets WHERE account_id=${accountId}::uuid AND template_id = ANY(${ids}::uuid[])
    UNION ALL
    SELECT DISTINCT 'login_code', otp_template_id::text FROM shop_storefronts WHERE account_id=${accountId}::uuid AND otp_template_id = ANY(${ids}::uuid[])`);
  const places = new Map<string, TemplatePlace[]>(rows.map((row) => [row.id, []]));
  const found = [...attribute(await copiesOf(tx, accountId, names), named).map(({ use, id }) => ({ place: use.place, id })), ...byId];
  for (const { place, id } of found) {
    const list = places.get(id);
    if (list && !list.includes(place)) list.push(place);
  }
  return places;
}

/** What uses the chosen templates, for the delete dialog. Ids of another workspace are left out. */
export async function readTemplateUsage(ctx: Member, ids: readonly string[]): Promise<Record<string, TemplateUse>> {
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<TemplateKey[]>`SELECT id::text AS id, name, language FROM message_templates
      WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${[...ids]}::uuid[])`;
    if (!rows.length) return {};
    const usage = await templateUsage(tx, ctx.accountId, rows);
    const places = await templatePlaces(tx, ctx.accountId, rows);
    return Object.fromEntries(rows.map((row) => [row.id, { ...usage[row.id], places: places.get(row.id) ?? [] }]));
  });
}

type AuditAction = 'templates.archived' | 'templates.unarchived' | 'templates.teams_set' | 'templates.delete_requested';

async function audit(tx: TenantTransaction, ctx: Member, action: AuditAction, count: number): Promise<void> {
  if (!count) return;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,metadata)
    VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${action},${JSON.stringify({ count })}::jsonb)`;
}

/** Hides the templates from members' lists; returns the ids it changed. One waiting to be deleted is left alone. */
export async function archiveTemplates(ctx: Member, ids: readonly string[]): Promise<string[]> {
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`UPDATE message_templates SET archived_at=now(), archived_by=${ctx.userId}::uuid
      WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${[...ids]}::uuid[]) AND archived_at IS NULL AND delete_requested_at IS NULL
      RETURNING id::text AS id`;
    await audit(tx, ctx, 'templates.archived', rows.length);
    return rows.map((row) => row.id);
  });
}

/** Lists the templates again; returns the ids it changed. */
export async function unarchiveTemplates(ctx: Member, ids: readonly string[]): Promise<string[]> {
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`UPDATE message_templates SET archived_at=NULL, archived_by=NULL
      WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${[...ids]}::uuid[]) AND archived_at IS NOT NULL AND delete_requested_at IS NULL
      RETURNING id::text AS id`;
    await audit(tx, ctx, 'templates.unarchived', rows.length);
    return rows.map((row) => row.id);
  });
}

/**
 * Replaces the teams of every chosen template; no team removes the limit. Refuses a team that is not this workspace's
 * (UnknownTeamError) before anything is written. Returns the ids it set.
 */
export async function setTemplateTeams(ctx: Member, ids: readonly string[], teamIds: readonly string[]): Promise<string[]> {
  const teams = [...new Set(teamIds.map((id) => id.toLowerCase()))];
  return withTenant(ctx, async (tx) => {
    if (teams.length) {
      const known = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM teams
        WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${teams}::uuid[]) FOR SHARE`;
      if (known.length !== teams.length) throw new UnknownTeamError();
    }
    // Locked in one order, so two admins setting teams at once replace each other's choice whole.
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM message_templates
      WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${[...ids]}::uuid[]) ORDER BY id FOR UPDATE`;
    const found = rows.map((row) => row.id);
    if (!found.length) return found;
    await tx.$executeRaw`DELETE FROM template_team_limits WHERE account_id=${ctx.accountId}::uuid AND template_id = ANY(${found}::uuid[])`;
    if (teams.length)
      await tx.$executeRaw`INSERT INTO template_team_limits(account_id,template_id,team_id,created_by)
        SELECT ${ctx.accountId}::uuid, t.id, g.id, ${ctx.userId}::uuid FROM unnest(${found}::uuid[]) AS t(id) CROSS JOIN unnest(${teams}::uuid[]) AS g(id)`;
    await audit(tx, ctx, 'templates.teams_set', found.length);
    return found;
  });
}

const deleteKey = (id: string, requestedAt: Date) => `template-delete:${id}:${requestedAt.getTime()}`;

/** The marked templates whose delete job is still waiting or running. */
async function liveDeletes(tx: TenantTransaction, accountId: string, rows: readonly { id: string; delete_requested_at: Date | string | null }[]): Promise<Set<string>> {
  const keys = new Map(rows.flatMap((row) => (row.delete_requested_at ? [[deleteKey(row.id, new Date(row.delete_requested_at)), row.id] as const] : [])));
  if (!keys.size) return new Set();
  const jobs = await tx.$queryRaw<{ dedupe_key: string }[]>`SELECT dedupe_key FROM jobs
    WHERE tenant_id=${accountId}::uuid AND dedupe_key = ANY(${[...keys.keys()]}::text[]) AND status IN ('pending','running')`;
  return new Set(jobs.map((job) => keys.get(job.dedupe_key)!));
}

/** Marks the templates and queues one delete job for each, in one transaction. One answer per id, in the order asked. */
export async function requestTemplateDeletes(ctx: Member, ids: readonly string[], now: Date = new Date()): Promise<OrganiseOutcome[]> {
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<(TemplateKey & { delete_requested_at: Date | null })[]>`
      SELECT id::text AS id, name, language, delete_requested_at FROM message_templates
      WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${[...ids]}::uuid[]) ORDER BY id FOR UPDATE`;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const usage = await templateUsage(tx, ctx.accountId, rows);
    // A mark whose job died with its worker would otherwise stay for good: only one with a live job counts as queued.
    const live = await liveDeletes(tx, ctx.accountId, rows);
    const results: OrganiseOutcome[] = [];
    let queued = 0;
    for (const id of ids) {
      const row = byId.get(id.toLowerCase());
      if (!row) { results.push({ id, result: 'not_found' }); continue; }
      if (usage[row.id].blocking > 0) {
        // Without a job left to clear it, the old mark would keep the template hidden: list it again with the reason.
        if (row.delete_requested_at && !live.has(row.id))
          await tx.$executeRaw`UPDATE message_templates SET delete_requested_at=NULL, delete_error='in_use'
            WHERE account_id=${ctx.accountId}::uuid AND id=${row.id}::uuid`;
        results.push({ id, result: 'refused_in_use' });
        continue;
      }
      results.push({ id, result: 'queued' });
      if (live.has(row.id)) continue;
      await tx.$executeRaw`UPDATE message_templates SET delete_requested_at=${now}, delete_error=NULL
        WHERE account_id=${ctx.accountId}::uuid AND id=${row.id}::uuid`;
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
        VALUES(${TEMPLATE_DELETE_JOB},${ctx.accountId}::uuid,${JSON.stringify({ templateId: row.id })}::jsonb,${deleteKey(row.id, now)},5)
        ON CONFLICT (dedupe_key) DO NOTHING`;
      queued++;
    }
    await audit(tx, ctx, 'templates.delete_requested', queued);
    return results;
  });
}

/** `delete_stalled`: marked, but its job died with the worker, so only asking again finishes it. */
export type HiddenTemplate = MessageTemplate & { delete_stalled?: boolean };

/** Archived templates and those waiting to be deleted, newest first (the admin's archived view). */
export async function listHiddenTemplates(ctx: Member): Promise<HiddenTemplate[]> {
  return withTenant(ctx, async (tx) => {
    const rows = (await tx.$queryRaw<{ row: MessageTemplate }[]>`
    SELECT to_jsonb(t) AS row FROM message_templates t
    WHERE t.account_id=${ctx.accountId}::uuid AND (t.archived_at IS NOT NULL OR t.delete_requested_at IS NOT NULL)
    ORDER BY t.created_at DESC, t.id LIMIT ${ORGANISE_LIMITS.hidden}`).map(({ row }) => row);
    const marked = rows.map((row) => ({ id: row.id, delete_requested_at: row.delete_requested_at ?? null }));
    const live = await liveDeletes(tx, ctx.accountId, marked);
    return rows.map((row) => (row.delete_requested_at && !live.has(row.id) ? { ...row, delete_stalled: true } : row));
  });
}

/** The team limit of each limited template. */
export async function listTeamLimits(ctx: Member): Promise<{ template_id: string; team_ids: string[] }[]> {
  return withTenant(ctx, (tx) => tx.$queryRaw<{ template_id: string; team_ids: string[] }[]>`
    SELECT template_id::text AS template_id, array_agg(team_id::text ORDER BY team_id) AS team_ids FROM template_team_limits
    WHERE account_id=${ctx.accountId}::uuid GROUP BY template_id ORDER BY template_id`);
}
