/**
 * The team limit and the delete mark at send time (v3.1-d), checked on the server by the routes where a member sends a
 * template themselves: the inbox and contact send, a new campaign (API and new-arrivals ones too) and a campaign test. Hiding a template in the screens is
 * not enough on its own. Automated sends never come here.
 */
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { visibilityRestricted } from '@/lib/inbox/inbox-scope';
import { pickTemplateRow } from './template-body';
import { templateOrganiseEnabled } from './template-organise-flag';
import { templateTeamAllowsSql, templateVisibleSql } from './template-visibility';

export type TemplateSendRefusal = 'team' | 'deleting';
export type TemplateRef = { id: string } | { name: string; language?: string | null };

/** Our machine code and status for each refusal; the wording is Api.templates.organise.<refusal>. */
export const TEMPLATE_REFUSALS = {
  team: { code: 'template_team_restricted', status: 403 },
  deleting: { code: 'template_being_deleted', status: 409 },
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The approved templates this member's own screens list, newest first; null while the switch is off (nothing is hidden). For
 * server code that hands a member templates: the server's reads, unlike the browser's, are not filtered.
 */
export async function listedApprovedTemplateIds(ctx: Pick<TenantContext, 'accountId' | 'userId' | 'role'>, limit: number): Promise<string[] | null> {
  if (!templateOrganiseEnabled()) return null;
  const rows = await withTenant(ctx, (tx) => tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT t.id::text AS id FROM message_templates t WHERE t.account_id = ${ctx.accountId}::uuid AND t.status = 'APPROVED'
      AND ${Prisma.raw(templateVisibleSql('t', visibilityRestricted(ctx.role)))}
    ORDER BY t.created_at DESC, t.id LIMIT ${limit}`));
  return rows.map((row) => row.id);
}

/**
 * Why this member may not send the template, or null. Without a language every language of the name is checked, so leaving it
 * out never gets around a limit. An unknown template is null: the caller's own not-found answers.
 */
export async function templateSendRefusalFor(
  ctx: Pick<TenantContext, 'accountId' | 'userId' | 'role'>,
  ref: TemplateRef,
): Promise<TemplateSendRefusal | null> {
  if (!templateOrganiseEnabled()) return null;
  if ('id' in ref && !UUID.test(ref.id)) return null;
  const which = 'id' in ref ? Prisma.sql`t.id = ${ref.id}::uuid` : Prisma.sql`t.name = ${ref.name}`;
  const found = await withTenant(ctx, (tx) => tx.$queryRaw<{ language: string | null; deleting: boolean; allowed: boolean }[]>(Prisma.sql`
    SELECT t.language, t.delete_requested_at IS NOT NULL AS deleting, ${Prisma.raw(templateTeamAllowsSql('t'))} AS allowed
    FROM message_templates t WHERE t.account_id = ${ctx.accountId}::uuid AND ${which}`));
  // The copy the send itself would pick (en for en_US, and so on: resolveTemplateRow); when it picks none, every language counts.
  const picked = 'name' in ref && ref.language ? pickTemplateRow(found, ref.language) : undefined;
  const rows = picked ? [picked] : found;
  if (rows.some((row) => row.deleting)) return 'deleting';
  if (visibilityRestricted(ctx.role) && rows.some((row) => !row.allowed)) return 'team';
  return null;
}
