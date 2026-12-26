/**
 * Daily template sync (whatsapp.template_sync): the "Sync from Meta" logic (lib/whatsapp/template-sync)
 * run by the worker for every workspace with a connected number, so a template Meta paused, disabled
 * or rejected shows up even when the template webhooks are not subscribed.
 *
 * One job per workspace per UTC day (dedupe key); several workers never double up. A template report with a status the app does
 * not know, or an unpause with an unclear answer, asks for one more, at most once an hour (queueTemplateSync). A Meta error or
 * timeout is logged as a fixed category and the job completes (tomorrow's run tries again); a database
 * error throws so the job retries. Tokens, Meta messages and template content are never logged.
 */
import { createAdminClient } from '@/lib/data/admin';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { enqueueJob } from '@/lib/jobs/queue';
import { orderNumbers, type SenderConfigRow } from './sender-config';
import { syncTemplatesFromMeta, TemplateSyncMetaError, type TemplateSyncResult } from './template-sync';

export const TEMPLATE_SYNC_JOB = 'whatsapp.template_sync';
const DAY_MS = 24 * 60 * 60 * 1000;
/** How often the scheduler looks for workspaces (a newly connected one waits at most this long). */
const SCHEDULE_CHECK_MS = 60 * 60 * 1000;

/** One job per workspace per UTC day. */
export function templateSyncDedupeKey(accountId: string, now: number): string {
  return `whatsapp-templates:${accountId}:${Math.floor(now / DAY_MS)}`;
}

/**
 * One extra sync for one workspace, at most once per clock hour. When this hour's has already started, the next hour's is
 * queued, so what happened in between is still read.
 */
export async function queueTemplateSync(accountId: string, now: number = Date.now()): Promise<void> {
  const hour = Math.floor(now / SCHEDULE_CHECK_MS);
  const queue = (h: number, runAt?: Date) => enqueueJob(TEMPLATE_SYNC_JOB, {},
    { tenantId: accountId, dedupeKey: `whatsapp-templates:${accountId}:report:${h}`, maxAttempts: 3, ...(runAt && { runAt }) });
  const id = await queue(hour);
  const [job] = await getWorkerPrisma().$queryRaw<{ status: string }[]>`SELECT status FROM jobs WHERE id=${id}::uuid`;
  if (job?.status !== 'pending') await queue(hour + 1, new Date((hour + 1) * SCHEDULE_CHECK_MS));
}

let lastScheduleCheck = Number.NEGATIVE_INFINITY;

/** Queue today's sync for every workspace with a connected number. Returns how many were offered. */
export async function scheduleTemplateSync(now: number = Date.now(), force = false): Promise<number> {
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  // The health sync's fixed projection: connected numbers' workspace and id, never a token.
  const numbers = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT DISTINCT account_id FROM crm_whatsapp_numbers_for_health_sync()`;
  for (const { account_id } of numbers)
    await enqueueJob(TEMPLATE_SYNC_JOB, {}, { tenantId: account_id, dedupeKey: templateSyncDedupeKey(account_id, now), maxAttempts: 3 });
  lastScheduleCheck = now;
  return numbers.length;
}

/** Test hook: forget when the scheduler last looked. */
export function resetTemplateSyncScheduleForTests(): void {
  lastScheduleCheck = Number.NEGATIVE_INFINITY;
}

/**
 * Sync one workspace's templates: one connected number with a token per WABA (the default number's
 * WABA first). Null when there is nothing to sync or Meta could not be read.
 */
export async function runScheduledTemplateSync(accountId: string): Promise<TemplateSyncResult | null> {
  const db = createAdminClient({ accountId, role: 'owner' });
  const { data, error } = await db.from('whatsapp_config').select('*').eq('account_id', accountId);
  if (error) throw new Error('Template sync number lookup failed');
  const seen = new Set<string>();
  const wabaNumbers = orderNumbers((data ?? []) as SenderConfigRow[]).filter((row) => {
    if (row.status !== 'connected' || !row.access_token || !row.waba_id || !row.user_id || seen.has(row.waba_id)) return false;
    seen.add(row.waba_id);
    return true;
  });
  if (!wabaNumbers.length) return null;
  try {
    return await syncTemplatesFromMeta({
      db, accountId,
      // The audit user on synced rows: the owner of the number whose token read them.
      userId: wabaNumbers[0].user_id as string,
      wabaNumbers,
      events: { context: { accountId, role: 'owner' }, worker: true },
    });
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    if (err instanceof TemplateSyncMetaError) {
      console.warn('[template-sync] scheduled sync skipped', { category: `meta_${err.httpStatus}` });
      return null;
    }
    if (!timeout) throw err;
    console.warn('[template-sync] scheduled sync skipped', { category: 'timeout' });
    return null;
  }
}
