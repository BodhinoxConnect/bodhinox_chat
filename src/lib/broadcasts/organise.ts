// ============================================================
// Organising the Broadcasts list (v3.1-c): labels on campaigns and the archive.
//
// Archive is a view of that list only. It changes archived_at and nothing else: not the status, the recipients or a
// job, so it can never stop or start a send. It is refused for a campaign that is scheduled, sending or paused, and
// while recipients still wait: people held back by an A/B test, or a send whose outcome is unknown (reconcile.ts), so
// staff do not lose sight of them. That includes a cancelled campaign's message that was on its way: its row stays
// 'pending' while its send intent is open. An admin settles one a crashed worker left in Settings > Needs review, which
// closes the intent. An API campaign rests at 'sent' between batches: it may be archived, and its next batch takes it
// out again. The other half of the rule is the trigger broadcasts_unarchive_live: whatever makes
// an archived campaign live again also takes it out of the archive. Both sides lock the campaign's row, so archiving
// at the same moment as scheduling is safe in either order.
//
// A label is a name on a campaign (broadcast_labels). There is no catalogue: a name exists while a campaign carries it.
// Every query runs inside withTenant as the live member, with an explicit account_id beside row-level security.
// ============================================================
import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';

import { withoutJit } from '@/lib/analytics/queries';
import { campaignIdUsableSql, campaignUsableSql } from '@/lib/analytics/usable-channels';
import { toErrorResponse } from '@/lib/auth/account';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { likePrefix } from '@/lib/flows/replay';
import { isUuid, parseLabelName } from '@/lib/inbox/labels';
import { MAX_SALES_CAMPAIGNS } from './attribution';
import { ARCHIVABLE_STATUSES, LABEL_LIMITS } from './organise-flag';
import { uncertainRow } from './reconcile';

/** The most campaign ids a label filter returns (the data contract's limit for an `in` filter). */
export const MAX_LABELLED_CAMPAIGNS = 1000;
/** Per-member budget for archive and label writes. */
export const ORGANISE_WRITE_LIMIT = { limit: 60, windowMs: 60_000 };

export type OrganiseErrorCode = 'not_found' | 'campaign_live' | 'needs_review' | 'invalid_labels' | 'label_limit';

export class OrganiseError extends Error {
  constructor(readonly code: OrganiseErrorCode, readonly status: 400 | 404 | 409) {
    super(code);
    this.name = 'OrganiseError';
  }
}

/** 400/404/409 with the code; anything else goes through toErrorResponse. */
export function organiseErrorResponse(error: unknown): NextResponse {
  if (error instanceof OrganiseError) return NextResponse.json({ error: error.code, code: error.code }, { status: error.status });
  return toErrorResponse(error);
}

/** Ids only: no campaign name or label text. */
async function audit(tx: TenantTransaction, scope: TenantContext, action: string, broadcastId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${scope.accountId}::uuid,${scope.userId ?? null}::uuid,${action},${broadcastId},
      ${JSON.stringify({ broadcast_id: broadcastId })}::jsonb)`;
}

/** A campaign the member may not see is answered like an unknown one. */
async function campaignRow(tx: TenantTransaction, accountId: string, id: string): Promise<{ status: string; archived_at: Date | null }> {
  const [row] = await tx.$queryRaw<{ status: string; archived_at: Date | null }[]>`
    SELECT status, archived_at FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND ${campaignUsableSql(accountId)}`;
  if (!row) throw new OrganiseError('not_found', 404);
  return row;
}

/**
 * A recipient not settled yet (r) whose send may have reached Meta: its intent is still open. Only the intent tells:
 * cancelling a scheduled campaign leaves people 'pending' to whom nothing was ever sent. Keys are
 * `${account}:broadcast:${broadcast}:${recipientRow}:…` (broadcastIntentKey; outbound_intents_key_prefix_idx).
 */
function openSend(accountId: string, broadcastId: string): Prisma.Sql {
  const prefix = `${accountId}:broadcast:${broadcastId}:`;
  return Prisma.sql`r.status IN ('pending','cancelled') AND r.id::text IN (
    SELECT split_part(substr(i.idempotency_key, ${prefix.length + 1}::int), ':', 1) FROM outbound_intents i
    WHERE i.account_id=${accountId}::uuid AND i.idempotency_key LIKE ${likePrefix(prefix)}
      AND i.status IN ('dispatching','unknown'))`;
}

/** Put a campaign in the archive. Already archived is a success; see the header for when it is refused. */
export async function archiveBroadcast(scope: TenantContext, id: string): Promise<void> {
  if (!isUuid(id)) throw new OrganiseError('not_found', 404);
  await withTenant(scope, async (tx) => {
    await campaignRow(tx, scope.accountId, id);
    const done = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`UPDATE broadcasts b SET archived_at=now()
      WHERE b.account_id=${scope.accountId}::uuid AND b.id=${id}::uuid AND b.archived_at IS NULL
        AND b.status = ANY(${[...ARCHIVABLE_STATUSES]}::text[])
        AND NOT EXISTS (SELECT 1 FROM broadcast_recipients r
          WHERE r.account_id=b.account_id AND r.broadcast_id=b.id AND (r.status='held' OR (${uncertainRow}) OR (${openSend(scope.accountId, id.toLowerCase())})))
      RETURNING b.id::text AS id`);
    if (done.length) return audit(tx, scope, 'broadcast.archived', id);
    const row = await campaignRow(tx, scope.accountId, id);
    if (row.archived_at) return;
    throw new OrganiseError((ARCHIVABLE_STATUSES as readonly string[]).includes(row.status) ? 'needs_review' : 'campaign_live', 409);
  });
}

/** Back to the normal list. A campaign that is not archived is a success. */
export async function unarchiveBroadcast(scope: TenantContext, id: string): Promise<void> {
  if (!isUuid(id)) throw new OrganiseError('not_found', 404);
  await withTenant(scope, async (tx) => {
    await campaignRow(tx, scope.accountId, id);
    const changed = await tx.$executeRaw`UPDATE broadcasts SET archived_at=NULL
      WHERE account_id=${scope.accountId}::uuid AND id=${id}::uuid AND archived_at IS NOT NULL`;
    if (changed) await audit(tx, scope, 'broadcast.unarchived', id);
  });
}

/** Validates `{ labels: string[] }`: at most 10 names of 1 to 40 characters; repeats ignoring case keep the first. */
export function parseLabels(body: unknown): string[] {
  const input = body && typeof body === 'object' ? (body as { labels?: unknown }).labels : undefined;
  if (!Array.isArray(input) || input.length > LABEL_LIMITS.perCampaign) throw new OrganiseError('invalid_labels', 400);
  const names = new Map<string, string>();
  for (const value of input) {
    const name = parseLabelName(value);
    if (!name) throw new OrganiseError('invalid_labels', 400);
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}

/**
 * Replace a campaign's labels (any status: labels are display only). A name the workspace already uses keeps its
 * spelling. One writer per workspace at a time, so two members cannot pass the workspace limit together.
 */
export async function setBroadcastLabels(scope: TenantContext, id: string, names: readonly string[]): Promise<string[]> {
  if (!isUuid(id)) throw new OrganiseError('not_found', 404);
  const { accountId } = scope;
  const wanted = [...names];
  return withTenant(scope, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`campaign-labels:${accountId}`}, 0))`;
    await campaignRow(tx, accountId, id);
    await tx.$executeRaw`DELETE FROM broadcast_labels WHERE account_id=${accountId}::uuid AND broadcast_id=${id}::uuid
      AND lower(name) NOT IN (SELECT lower(n) FROM unnest(${wanted}::text[]) AS n)`;
    await tx.$executeRaw`INSERT INTO broadcast_labels(account_id,broadcast_id,name)
      SELECT ${accountId}::uuid, ${id}::uuid, COALESCE((SELECT l.name FROM broadcast_labels l
        WHERE l.account_id=${accountId}::uuid AND lower(l.name)=lower(n) ORDER BY l.created_at, l.name LIMIT 1), n)
      FROM unnest(${wanted}::text[]) AS n
      ON CONFLICT DO NOTHING`;
    const [{ total }] = await tx.$queryRaw<{ total: number }[]>`
      SELECT count(DISTINCT lower(name))::int AS total FROM broadcast_labels WHERE account_id=${accountId}::uuid`;
    // Thrown inside the transaction: nothing of this change is kept.
    if (total > LABEL_LIMITS.perWorkspace) throw new OrganiseError('label_limit', 409);
    const rows = await tx.$queryRaw<{ name: string }[]>`SELECT name FROM broadcast_labels
      WHERE account_id=${accountId}::uuid AND broadcast_id=${id}::uuid ORDER BY lower(name)`;
    return rows.map((row) => row.name);
  });
}

export interface CampaignLabels {
  /** Every label of the workspace with the number of campaigns carrying it. */
  labels: { name: string; campaigns: number }[];
  /** The labels of the asked campaigns; one without labels is absent. */
  by_campaign: Record<string, string[]>;
}

export async function listCampaignLabels(scope: TenantContext, ids: readonly string[]): Promise<CampaignLabels> {
  const asked = [...new Set(ids)].slice(0, MAX_SALES_CAMPAIGNS);
  return withTenant(scope, async (tx) => {
    await withoutJit(tx);
    const labels = await tx.$queryRaw<{ name: string; campaigns: number }[]>`
      SELECT min(name) AS name, count(*)::int AS campaigns FROM broadcast_labels
      WHERE account_id=${scope.accountId}::uuid GROUP BY lower(name) ORDER BY lower(name)`;
    const rows = asked.length ? await tx.$queryRaw<{ id: string; names: string[] }[]>`
      SELECT broadcast_id::text AS id, array_agg(name ORDER BY lower(name)) AS names FROM broadcast_labels
      WHERE account_id=${scope.accountId}::uuid AND broadcast_id = ANY(${asked}::uuid[])
        AND ${campaignIdUsableSql(scope.accountId, Prisma.sql`broadcast_labels.broadcast_id`)} GROUP BY broadcast_id` : [];
    return { labels, by_campaign: Object.fromEntries(rows.map((row) => [row.id, row.names])) };
  });
}

/** The campaigns carrying a label (any case), newest first; `capped` when there are more than MAX_LABELLED_CAMPAIGNS. */
export async function campaignIdsWithLabel(scope: TenantContext, name: string): Promise<{ ids: string[]; capped: boolean }> {
  const rows = await withTenant(scope, async (tx) => (await withoutJit(tx), tx.$queryRaw<{ id: string }[]>`
    SELECT b.id::text AS id FROM broadcast_labels l
    JOIN broadcasts b ON b.account_id=l.account_id AND b.id=l.broadcast_id
    WHERE l.account_id=${scope.accountId}::uuid AND lower(l.name)=lower(${name}) AND ${campaignIdUsableSql(scope.accountId, Prisma.sql`b.id`)}
    ORDER BY b.created_at DESC, b.id DESC LIMIT ${MAX_LABELLED_CAMPAIGNS + 1}`));
  return { ids: rows.slice(0, MAX_LABELLED_CAMPAIGNS).map((row) => row.id), capped: rows.length > MAX_LABELLED_CAMPAIGNS };
}
