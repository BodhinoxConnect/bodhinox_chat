// ie-a: a campaign and quiet hours: the wake-up of the people a pass held, and whether a Resume or "Retry failed" would
// only hold people. Server only.
import { loadBroadcastVersions } from '@/lib/broadcasts/ab-variants';
import { sendSuppression, type ConsentState } from '@/lib/contacts/consent';
import type { DataClient } from '@/lib/data/types';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { enqueueJob } from '@/lib/jobs/queue';
import type { ResumeScope } from '@/lib/whatsapp/broadcast-resume';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { sendGuardEnabled } from './flag';
import { guardWakeAt, loadActiveSendGuard, quietHoldUntil } from './guard';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** In the payload of a running "Retry failed" job: its lease, once its work is done. Never part of a job queued after it. */
export const WORK_DONE = 'workDone';
type RunningJob = { id: string; lease_token: string };

/**
 * A pass of "Retry failed" has done its work, and whatever follows has its own job: nobody waits for this one any more
 * (retryStillWaits). The mark is this run's lease, so it means nothing once the job is queued, claimed or resumed again.
 */
export async function markWorkDone(accountId: string, job: RunningJob): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE jobs SET payload=payload || jsonb_build_object(${WORK_DONE}::text, lease_token)
    WHERE tenant_id=${accountId}::uuid AND id=${job.id}::uuid AND lease_token=${job.lease_token}::uuid AND status='running'
      AND payload->>'scope' IN ('failed','all')`, getWorkerPrisma());
}

/** The only people a "Retry failed" wake-up tries, from its job payload; undefined for every other pass. */
export function heldRecipientIds(payload: Record<string, unknown>): string[] | undefined {
  const ids = payload.recipientIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && UUID.test(id)) : undefined;
}

/**
 * One pass for the time the first held person may be sent to. Pending people need no list (whoever is still pending is
 * tried); failed ones do, or the wake-up would also try the people whose retry was just refused.
 *
 * Skipped when the same wake-up is already waiting. The running job never counts as waiting, and the new one is named
 * after it: it may itself be the wake-up, run early by a slow clock, and must be able to queue the next one. Two passes of
 * a campaign never run this at once (delivery lock). The payload is compared too, so a Resume with another media link
 * keeps its own wake-up.
 */
export async function queueCampaignWakeUp(input: {
  accountId: string; broadcastId: string; scope: ResumeScope; payload: Record<string, unknown>; jobId: string;
  until: Date; held: string[];
}): Promise<void> {
  const { accountId, broadcastId, jobId, until } = input;
  // The retry itself is already applied.
  const { retryId: _retry, recipientIds: _ids, ...rest } = input.payload;
  void _retry; void _ids;
  for (const scope of input.scope === 'all' ? (['pending', 'failed'] as const) : [input.scope]) {
    const payload = { ...rest, scope, throttles: 0, ...(scope === 'failed' ? { recipientIds: [...input.held].sort() } : {}) };
    const name = `broadcast:${broadcastId}:guard:${scope}:${until.getTime()}:`;
    const waiting = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
      SELECT 1 FROM jobs WHERE tenant_id=${accountId}::uuid AND type='broadcast.dispatch' AND status='pending' AND run_at >= ${until}
        AND id <> ${jobId}::uuid AND starts_with(dedupe_key, ${name}) AND payload=${JSON.stringify(payload)}::jsonb LIMIT 1`, getWorkerPrisma());
    if (waiting.length) continue;
    // Resume runs the campaign's first job row again, so a finished wake-up may already have this name: it is queued again.
    await enqueueJob('broadcast.dispatch', payload, { tenantId: accountId, runAt: guardWakeAt(until), requeueCompleted: true, dedupeKey: `${name}${jobId}` });
  }
}

/**
 * Whether another pass of "Retry failed" (links left, quiet hours, the next day, Meta's rate limit) is still to come or at work: it
 * settles the campaign, once. One whose worker died on its last attempt never runs again, so it does not count.
 *
 * Asked by a pass that has done its work. It says so of its own job first (markWorkDone), and such a job is not waited for: of two
 * passes that end together, each would leave the ending to the other. On purpose not in one transaction: the last of them then sees
 * every other mark, without locking the campaign. When several see that, finalizeBroadcastStatus still ends the campaign once.
 */
export async function retryStillWaits(accountId: string, broadcastId: string, job: RunningJob): Promise<boolean> {
  await markWorkDone(accountId, job);
  const waiting = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM jobs WHERE tenant_id=${accountId}::uuid AND type='broadcast.dispatch' AND id<>${job.id}::uuid
      AND (status='pending' OR (status='running' AND CASE WHEN lease_until >= now()
        THEN (payload->>${WORK_DONE}::text = lease_token::text) IS NOT TRUE ELSE attempts < max_attempts END))
      AND payload->>'broadcastId'=${broadcastId} AND payload->>'scope' IN ('failed','all') LIMIT 1`, getWorkerPrisma());
  return waiting.length > 0;
}

type RecipientContact = { phone?: string | null; wa_user_id?: string | null } & ConsentState;

/**
 * Whether the next pass of this campaign would only hold people: every template is a marketing one and it is quiet hours
 * for everybody the pass would try. `recipients` reads their contacts, only when that matters.
 */
export async function campaignWaitsForQuietHours(db: DataClient, accountId: string, broadcastId: string,
  template: { name: string; language: string | null },
  recipients: () => PromiseLike<{ data: unknown; error: unknown }>): Promise<boolean> {
  if (!sendGuardEnabled()) return false;
  const guard = await loadActiveSendGuard(accountId);
  if (!guard?.settings.quietHoursEnabled) return false;
  const versions = await loadBroadcastVersions(accountId, broadcastId);
  for (const t of versions.length ? versions.map((v) => ({ name: v.template_name, language: v.template_language })) : [template])
    if ((await resolveTemplateRow(db, accountId, t.name, t.language)).row?.category?.toUpperCase() !== 'MARKETING') return false;
  const { data, error } = await recipients();
  if (error) throw new Error('Broadcast recipient lookup failed');
  const now = new Date();
  // The pass does not send to a contact who opted out or has no address, so they do not count.
  const targets = ((data ?? []) as { contact: RecipientContact | RecipientContact[] | null }[]).flatMap((row) => {
    const contact = (Array.isArray(row.contact) ? row.contact[0] : row.contact) ?? null;
    const target = sendSuppression(contact) ? null : resolveContactSendTarget(contact)?.target;
    return target ? [target] : [];
  });
  return targets.length > 0 && targets.every((target) => quietHoldUntil(guard, target, now) !== null);
}
