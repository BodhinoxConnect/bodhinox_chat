// The one way to queue work for a CRM (v2.1-d; v2.1-h, i and j use it too). Ids only, never text.
import type { TenantTransaction } from '@/lib/db/tenant';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import type { CRM_BACKFILL_KIND, CrmSyncKind } from './providers';

export const CRM_SYNC_JOB = 'crm.sync';
/** Which attempt of the job this is. */
export interface JobTurn { attempts: number; maxAttempts: number }

/** One lane per connection: its jobs run one at a time, which also keeps us under the CRM's request limits. False: already queued. */
export async function queueCrmSyncTx(tx: TenantTransaction, input: {
  accountId: string; connectionId: string; kind: CrmSyncKind | typeof CRM_BACKFILL_KIND; subjectId: string; dedupeKey: string; runAt?: Date;
  /** v2.1-h: a person asked for this contact, so "Send new contacts" being off does not stop it. */
  manual?: true;
  maxAttempts?: number;
  /** left-b: how far the run was when this page was queued, so a page that runs twice does not walk on. */
  step?: number;
}): Promise<boolean> {
  assertLiveEffects('job');
  const payload = { connectionId: input.connectionId, kind: input.kind, subjectId: input.subjectId, ...(input.manual ? { manual: true } : {}),
    ...(input.step === undefined ? {} : { step: input.step }) };
  return (await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, run_at, max_attempts)
    VALUES(${CRM_SYNC_JOB}, ${input.accountId}::uuid, ${JSON.stringify(payload)}::jsonb, ${input.dedupeKey}, ${`crm:${input.connectionId}`},
      ${input.runAt ?? new Date()}, ${input.maxAttempts ?? 5})
    ON CONFLICT (dedupe_key) DO NOTHING`) > 0;
}
