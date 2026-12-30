/**
 * The stored versions of an A/B campaign (broadcast_variants), for the sender and the gates around it. Server only.
 * A recipient's version is broadcast_recipients.variant_id, written once by createCampaign; nothing here reassigns it.
 */
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';
import { templateUnavailable } from '@/lib/whatsapp/send-refusal-codes';

export interface StoredBroadcastVersion {
  id: string;
  template_name: string;
  template_language: string;
  template_variables: Record<string, unknown> | null;
  header_media_url: string | null;
}

export function loadBroadcastVersions(accountId: string, broadcastId: string): Promise<StoredBroadcastVersion[]> {
  return withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<StoredBroadcastVersion[]>`
    SELECT id::text AS id, template_name, template_language, template_variables, header_media_url FROM broadcast_variants
    WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid ORDER BY position`, getWorkerPrisma());
}

/**
 * For rows of `broadcast_variants v`: false for the version that lost a finished hold-out test (v1.4-m). Nobody else
 * gets it, so its template no longer pauses or blocks the campaign.
 */
export const versionStillNeeded = Prisma.sql`NOT EXISTS (SELECT 1 FROM broadcast_ab_holdouts h WHERE h.account_id=v.account_id
  AND h.broadcast_id=v.broadcast_id AND h.state='released' AND h.winner_variant_id<>v.id)`;

/** Every version, and whether Meta paused, disabled or rejected its template. */
async function versionTemplates(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<{ id: string; needed: boolean; unavailable: boolean; kind: string }[]> {
  const rows = await tx.$queryRaw<{ id: string; needed: boolean; status: string | null; kind: string }[]>`
    SELECT v.id::text AS id, t.status, t.template_kind AS kind, ${versionStillNeeded} AS needed FROM broadcast_variants v
    CROSS JOIN LATERAL (SELECT m.status, m.template_kind FROM message_templates m WHERE m.account_id=v.account_id AND m.name=v.template_name
      AND m.language IS NOT DISTINCT FROM v.template_language ORDER BY m.updated_at DESC NULLS LAST LIMIT 1) t
    WHERE v.account_id=${accountId}::uuid AND v.broadcast_id=${broadcastId}::uuid`;
  return rows.map((row) => ({ ...row, unavailable: templateUnavailable(row) }));
}

/** True when Meta paused, disabled or rejected the template of any version still needed; false for a campaign without versions. */
export async function versionTemplateUnavailable(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<boolean> {
  return (await versionTemplates(tx, accountId, broadcastId)).some((v) => v.needed && v.unavailable);
}

/**
 * The losing version of a finished hold-out test when its template cannot be sent, else null. "Retry failed" leaves its
 * failed recipients out: Meta would refuse the first of them and pause the campaign for everyone waiting for the winner.
 * The same for a template that got a product kind meanwhile (backlog 75): an A/B test has no products to send with it.
 */
export async function lostVersionUnavailable(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<string | null> {
  return (await versionTemplates(tx, accountId, broadcastId)).find((v) => !v.needed && (v.unavailable || isProductTemplateKind(v.kind)))?.id ?? null;
}

/** The template one recipient's version uses; undefined when the recipient has no version. */
export async function recipientTemplateName(accountId: string, recipientId: string): Promise<string | undefined> {
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ template_name: string }[]>`
    SELECT v.template_name FROM broadcast_recipients r
    JOIN broadcast_variants v ON v.account_id=r.account_id AND v.broadcast_id=r.broadcast_id AND v.id=r.variant_id
    WHERE r.account_id=${accountId}::uuid AND r.id=${recipientId}::uuid`, getWorkerPrisma());
  return row?.template_name;
}
