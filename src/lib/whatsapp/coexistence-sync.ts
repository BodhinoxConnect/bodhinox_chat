/**
 * WhatsApp Business app coexistence: the one-time data requests after connecting.
 *
 * connectCoexistenceSignup queues one whatsapp.coexistence_sync job with the
 * connected state. The job asks Meta (POST /{phone_number_id}/smb_app_data) for
 * the business's WhatsApp Business app contacts (sync_type smb_app_state_sync),
 * then its chat history (sync_type history). Meta answers each with webhooks
 * (coexistence-webhooks.ts) and accepts each request only once per onboarding,
 * within 24 hours of it.
 *
 * Each request is an outbound intent on the number's row: claimed 'pending' ->
 * 'dispatching' before the call, then 'requested' (with Meta's request id, kept for
 * support) or 'failed' (Meta refused it with a 4xx). Any other outcome (timeout,
 * 5xx, a crash between the call and the save) is 'uncertain': a 'dispatching' row
 * found by a later attempt is marked 'uncertain', never sent again. Settings shows
 * failed and uncertain requests; the admin reconnects the number to start over.
 *
 * Tokens, Meta messages and customer content are never logged or stored here.
 */
import type { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { decrypt } from './encryption';
import { MetaApiError, requestSmbAppDataSync, type SmbAppDataSyncType } from './meta-api';

export const COEXISTENCE_SYNC_JOB = 'whatsapp.coexistence_sync';

/** Server switch for WhatsApp Business app coexistence: WHATSAPP_COEXISTENCE_ENABLED is 'true' exactly. */
export function coexistenceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHATSAPP_COEXISTENCE_ENABLED === 'true';
}

export type CoexistenceRequestState = 'pending' | 'dispatching' | 'requested' | 'failed' | 'uncertain';
export type CoexistenceHistoryState = CoexistenceRequestState | 'importing' | 'complete' | 'declined';

type StateColumn = 'coexistence_contacts_sync' | 'coexistence_history_sync';
type RequestIdColumn = 'coexistence_contacts_request_id' | 'coexistence_history_request_id';
interface Step { syncType: SmbAppDataSyncType; state: StateColumn; requestId: RequestIdColumn }

/** Meta's order: contacts first, then history. */
const STEPS: readonly Step[] = [
  { syncType: 'smb_app_state_sync', state: 'coexistence_contacts_sync', requestId: 'coexistence_contacts_request_id' },
  { syncType: 'history', state: 'coexistence_history_sync', requestId: 'coexistence_history_request_id' },
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CoexistenceSyncResult =
  | { status: 'skipped' }
  | { status: 'ran'; contacts: string; history: string };

/** One whatsapp.coexistence_sync job. Database errors throw (the job retries); Meta outcomes are recorded. */
export async function runCoexistenceSync(
  accountId: string,
  payload: Record<string, unknown>,
  assertLease: () => void = () => {}
): Promise<CoexistenceSyncResult> {
  if (payload.accountId !== accountId) throw new Error('Coexistence sync tenant mismatch');
  const configId = typeof payload.configId === 'string' && UUID.test(payload.configId) ? payload.configId : null;
  if (!configId) throw new Error('Invalid coexistence sync payload');
  const tenant = { accountId, role: 'owner' as const };
  const row = await withTenant(tenant, (tx) => tx.whatsapp_config.findFirst({
    where: { account_id: accountId, id: configId },
    select: {
      phone_number_id: true, access_token: true, status: true, coexistence_onboarded_at: true,
      coexistence_contacts_sync: true, coexistence_history_sync: true,
    },
  }), getWorkerPrisma());
  // Removed or disconnected since: nothing to ask for (a new connect queues a new job).
  if (!row || !row.coexistence_onboarded_at || row.status !== 'connected' || !row.access_token) return { status: 'skipped' };
  let accessToken: string;
  try {
    accessToken = decrypt(row.access_token);
  } catch {
    return { status: 'skipped' };
  }
  const outcome: Record<SmbAppDataSyncType, string> = { smb_app_state_sync: 'skipped', history: 'skipped' };
  for (const step of STEPS) {
    assertLease();
    outcome[step.syncType] = await runStep(accountId, configId, row.phone_number_id, accessToken, step, row[step.state]);
  }
  return { status: 'ran', contacts: outcome.smb_app_state_sync, history: outcome.history };
}

async function setState(accountId: string, configId: string, step: Step, from: string, data: Record<string, unknown>): Promise<number> {
  const result = await withTenant({ accountId, role: 'owner' }, (tx) => tx.whatsapp_config.updateMany({
    where: { account_id: accountId, id: configId, [step.state]: from } as Prisma.whatsapp_configWhereInput,
    data: { ...data, coexistence_sync_updated_at: new Date() } as Prisma.whatsapp_configUpdateManyMutationInput,
  }), getWorkerPrisma());
  return result.count;
}

async function runStep(accountId: string, configId: string, phoneNumberId: string, accessToken: string, step: Step, state: string | null): Promise<string> {
  if (state === 'dispatching') {
    // An earlier attempt claimed the request and stopped before recording the outcome:
    // Meta may have it, and it is accepted only once. Never send it again.
    await setState(accountId, configId, step, 'dispatching', { [step.state]: 'uncertain' });
    return 'uncertain';
  }
  if (state !== 'pending') return state ?? 'skipped';
  if ((await setState(accountId, configId, step, 'pending', { [step.state]: 'dispatching' })) !== 1) return 'skipped';
  let requestId: string | null;
  try {
    ({ requestId } = await requestSmbAppDataSync({ phoneNumberId, accessToken, syncType: step.syncType }));
  } catch (err) {
    const refused = err instanceof MetaApiError && err.httpStatus >= 400 && err.httpStatus < 500;
    const next = refused ? 'failed' : 'uncertain';
    // Meta's code and trace id only.
    console.error('[coexistence-sync] smb_app_data failed', {
      sync_type: step.syncType,
      outcome: next,
      code: err instanceof MetaApiError ? err.code : null,
      fbtrace_id: err instanceof MetaApiError ? err.fbtraceId : null,
    });
    // If this save fails the row stays 'dispatching'; the retry marks it uncertain.
    await setState(accountId, configId, step, 'dispatching', { [step.state]: next });
    return next;
  }
  // A history webhook may already have moved it on (importing, declined): that is fine.
  await setState(accountId, configId, step, 'dispatching', { [step.state]: 'requested', [step.requestId]: requestId });
  if (requestId) {
    await withTenant({ accountId, role: 'owner' }, (tx) => tx.whatsapp_config.updateMany({
      where: { account_id: accountId, id: configId, [step.requestId]: null } as Prisma.whatsapp_configWhereInput,
      data: { [step.requestId]: requestId } as Prisma.whatsapp_configUpdateManyMutationInput,
    }), getWorkerPrisma());
  }
  return 'requested';
}
