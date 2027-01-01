// Job router for Meta ads (reporting, leads, conversions, changes and ad creation). Handlers are lazy-imported so the
// worker loads Meta ads code only for its own jobs. Every tenant job runs
// inside withJobScope (src/lib/jobs/handlers.ts), so Graph calls go through
// leaseFetch and must never run inside an open database transaction.
import { planIncludes } from '@/lib/billing/feature-gate';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { adLeadSheetEnabled } from './lead-sheet-queue';
import { PAGE_WEBHOOK_PROVIDER } from './leads';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isMetaAdsJob(type: string): boolean {
  return type.startsWith('meta.');
}

/**
 * meta.page_webhook carries no tenant: load the receipt, skip it when it was
 * already processed, hand the payload to the leads handler (which resolves
 * each Page to its workspace), then mark it processed.
 */
export async function handleMetaPageWebhookJob(payload: Record<string, unknown>, assertLease: () => void = () => {}): Promise<void> {
  const receiptId = payload.receiptId;
  if (typeof receiptId !== 'string' || !UUID.test(receiptId)) throw new Error('Invalid job identifier');
  const prisma = getWorkerPrisma();
  const rows = await prisma.$queryRaw<{ payload: unknown; status: string }[]>`
    SELECT payload, status FROM webhook_receipts WHERE id=${receiptId}::uuid AND provider=${PAGE_WEBHOOK_PROVIDER}`;
  if (!rows[0] || rows[0].status === 'processed') return;
  assertLease();
  await (await import('./leads')).handlePageWebhookJob(rows[0].payload);
  assertLease();
  await prisma.$executeRaw`UPDATE webhook_receipts SET status='processed' WHERE id=${receiptId}::uuid`;
}

/**
 * Jobs that act for the workspace on Meta and stop when the plan lacks meta_ads: they finish
 * without doing anything (no throw, so no retries). Lead fetching and syncing, the ad object
 * mirror and already-queued ad changes and creations keep running (inbound is never dropped;
 * a change already sent must settle). Conversion events settle their own row as skipped
 * (handleCapiEventJob), and so do lead form auto-replies (handleLeadFollowupJob) and sheet rows (handleLeadSheetJob), so nothing is left queued.
 */
export const PLAN_GATED_META_JOBS: ReadonlySet<string> = new Set([
  'meta.ad_rules', 'meta.audience_sync', 'meta.deal_events', 'meta.insights_sync',
]);

/** Tenant-scoped meta.* jobs. */
export async function handleMetaAdsJob(accountId: string, type: string, payload: Record<string, unknown>,
  attempt?: { attempts: number; maxAttempts: number }): Promise<void> {
  if (payload.accountId !== undefined && payload.accountId !== accountId) throw new Error('Meta ads job tenant mismatch');
  if (PLAN_GATED_META_JOBS.has(type) && !(await planIncludes(accountId, 'meta_ads'))) return;
  switch (type) {
    case 'meta.leadgen_fetch':
      return (await import('./leads')).handleLeadgenFetchJob(accountId, payload);
    case 'meta.lead_followup':
      return (await import('./lead-followup')).handleLeadFollowupJob(accountId, payload, attempt);
    case 'meta.lead_sheet':
      return (await import('./lead-sheet')).handleLeadSheetJob(accountId, payload, attempt);
    case 'meta.leads_sync':
      // Backlog 55: sheet rows left waiting by a worker that died. Never in the way of the leads themselves.
      if (adLeadSheetEnabled())
        await import('./lead-sheet').then((m) => m.settleLostLeadSheets(accountId))
          .catch(() => console.error('[meta ads] settling lead sheet rows failed'));
      return (await import('./leads')).handleLeadsSyncJob(accountId, payload);
    case 'meta.insights_sync':
      return (await import('./insights')).handleInsightsSyncJob(accountId, payload);
    case 'meta.capi_event':
      return (await import('./capi')).handleCapiEventJob(accountId, payload, attempt);
    case 'meta.ad_objects_sync':
      return (await import('./manage')).handleAdObjectsSyncJob(accountId);
    case 'meta.ad_change':
      return (await import('./manage')).handleAdChangeJob(accountId, payload, attempt);
    case 'meta.ad_create':
      return (await import('./create')).handleAdCreateJob(accountId, payload, attempt);
    case 'meta.ad_rules':
      return (await import('./rules')).handleAdRulesJob(accountId);
    case 'meta.deal_events':
      await (await import('./deal-events')).handleDealEventsJob(accountId);
      return;
    case 'meta.audience_sync':
      return (await import('./audiences')).handleAudienceSyncJob(accountId, payload, attempt);
    default:
      // meta.page_webhook is routed before the tenant scope (handleMetaPageWebhookJob).
      throw new Error('Unsupported job type');
  }
}
