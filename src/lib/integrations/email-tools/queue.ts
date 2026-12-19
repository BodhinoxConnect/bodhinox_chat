// v2.4-g: the one way to queue a push to Mailchimp, in the caller's transaction (committed with the finish or the flow step, before
// anything is acknowledged). Ids only, never an email, a name or an answer. One lane per workspace: its pushes run one at a time.
import type { TenantTransaction } from '@/lib/db/tenant';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { EMAIL_TOOL_PUSH_JOB, emailToolLaneKey, PUSH_MAX_ATTEMPTS } from './config';

export type EmailToolSource = 'web_form' | 'flow';
/** `nodeKey`: the flow step that queued it, so each "Add to Mailchimp list" step of a run is its own push (never a web form's). */
export interface EmailToolPushPayload { source: EmailToolSource; subjectId: string; contactId?: string; nodeKey?: string }

/** False: already queued (the dedupe key). */
export async function queueEmailToolPushTx(tx: TenantTransaction, input: {
  accountId: string; source: EmailToolSource; subjectId: string; contactId?: string | null; nodeKey?: string; dedupeKey: string;
}): Promise<boolean> {
  assertLiveEffects('job');
  const payload: EmailToolPushPayload = { source: input.source, subjectId: input.subjectId, ...(input.contactId ? { contactId: input.contactId } : {}),
    ...(input.source === 'flow' && input.nodeKey ? { nodeKey: input.nodeKey } : {}) };
  return (await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, max_attempts)
    VALUES(${EMAIL_TOOL_PUSH_JOB}, ${input.accountId}::uuid, ${JSON.stringify(payload)}::jsonb, ${input.dedupeKey},
      ${emailToolLaneKey(input.accountId)}, ${PUSH_MAX_ATTEMPTS})
    ON CONFLICT (dedupe_key) DO NOTHING`) > 0;
}
