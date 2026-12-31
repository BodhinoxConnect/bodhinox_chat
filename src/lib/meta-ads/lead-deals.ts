// The sales pipeline on the Ads > Leads lists (backlog 57, AD_LEAD_DEALS_ENABLED): the deal shown for a lead's contact,
// the filter by its stage, and making a deal from a lead. A contact can have several deals; the one that counts is the
// newest open one, else the newest. Which member may see deals is decided by the route (leadDealsOf in leads-http.ts):
// without it no list, filter or export here is asked for a stage.
import { Prisma } from '@prisma/client';
import { createDeal, type CreateDealOutcome } from '@/lib/actions/deals';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { maskPhonesInText } from '@/lib/inbox/masking';

export interface LeadDealDto { id: string; pipeline: string; stage: string; status: 'open' | 'won' | 'lost' }

/** The lists add each lead's deal, and keep only leads in `stage`: a stage id, 'none' (no deal at all) or null (every lead). */
export interface LeadDeals { stage: string | null }

const STATUS = Prisma.sql`COALESCE(d.status,'open')`;

/** One row per contact: the deal that counts. `contacts` narrows d.contact_id. */
const countingDeals = (accountId: string, contacts: Prisma.Sql) => Prisma.sql`
  SELECT DISTINCT ON (d.contact_id) d.contact_id, d.id, d.pipeline_id, d.stage_id, ${STATUS} AS status
  FROM deals d WHERE d.account_id=${accountId}::uuid AND ${contacts}
  ORDER BY d.contact_id, (${STATUS}='open') DESC, d.created_at DESC NULLS LAST, d.id DESC`;

/** A condition on a lead's contact column, for the WHERE of a page, a count or an export. */
export function leadStageSql(accountId: string, contactId: Prisma.Sql, stage: string): Prisma.Sql {
  if (stage === 'none')
    return Prisma.sql`NOT EXISTS (SELECT 1 FROM deals d WHERE d.account_id=${accountId}::uuid AND d.contact_id=${contactId})`;
  return Prisma.sql`${contactId} IN (SELECT q.contact_id FROM (${countingDeals(accountId, Prisma.sql`d.contact_id IS NOT NULL`)}) q
    WHERE q.stage_id=${stage}::uuid)`;
}

/** The deal that counts for each of these contacts; a contact without a deal is not in the map. */
export async function loadLeadDeals(tx: TenantTransaction, accountId: string, contactIds: readonly (string | null)[]): Promise<Map<string, LeadDealDto>> {
  const ids = [...new Set(contactIds.filter((id) => id !== null))];
  if (!ids.length) return new Map();
  const rows = await tx.$queryRaw<(LeadDealDto & { contact_id: string })[]>(Prisma.sql`
    SELECT q.contact_id::text AS contact_id, q.id::text AS id, p.name AS pipeline, s.name AS stage, q.status
    FROM (${countingDeals(accountId, Prisma.sql`d.contact_id=ANY(${ids}::uuid[])`)}) q
    JOIN pipelines p ON p.account_id=${accountId}::uuid AND p.id=q.pipeline_id
    JOIN pipeline_stages s ON s.account_id=${accountId}::uuid AND s.id=q.stage_id`);
  return new Map(rows.map(({ contact_id, ...deal }) => [contact_id, deal]));
}

/** The export's columns about the deal, and one lead's cells. */
export const LEAD_DEAL_COLUMNS = ['Pipeline', 'Stage', 'Deal status'];
export const leadDealCells = (deal: LeadDealDto | null | undefined): string[] =>
  deal ? [deal.pipeline, deal.stage, deal.status] : LEAD_DEAL_COLUMNS.map(() => '');

export interface CreateLeadDealInput { contactId: string; pipelineId: string; stageId: string; assignedTo?: string | null }

/**
 * Makes a deal for the contact of a lead through the shared deal action, unless they already have an open one in any
 * pipeline ('exists', also for the second of two clicks). Answers the deal that then counts. 'not_a_lead': not a
 * contact of this workspace that came from a form or a chat ad.
 */
export async function createLeadDeal(ctx: TenantContext & { userId: string }, input: CreateLeadDealInput):
  Promise<{ outcome: CreateDealOutcome | 'not_a_lead'; deal: LeadDealDto | null }> {
  const { accountId, userId } = ctx;
  const [lead] = await withTenant(ctx, (tx) => tx.$queryRaw<{ name: string | null }[]>`
    SELECT c.name FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${input.contactId}::uuid
      AND (EXISTS(SELECT 1 FROM meta_leads l WHERE l.account_id=${accountId}::uuid AND l.contact_id=c.id AND l.status<>'erased')
        OR EXISTS(SELECT 1 FROM ad_referrals r WHERE r.account_id=${accountId}::uuid AND r.contact_id=c.id AND r.source_type='ad'))`);
  if (!lead) return { outcome: 'not_a_lead', deal: null };
  // Everyone with the area Deals reads the title, also members whose numbers are masked: never a phone number in it.
  const title = maskPhonesInText(lead.name?.trim() ?? '') || getT('Ads')('leads.newLead');
  const outcome = await createDeal({ ...input, accountId, userId, title, onlyWithoutOpenDeal: true });
  const deals = await withTenant(ctx, (tx) => loadLeadDeals(tx, accountId, [input.contactId]));
  return { outcome, deal: deals.get(input.contactId) ?? null };
}
