/**
 * Queues voice.postcall for one call (ca2-a), in the transaction that ends or confirms it. The statement decides itself: only an
 * answered call that has ended, that the phone company confirmed where it must (confirmation.ts), that no answering machine took, and that was not read yet.
 * One job row per call: a running one stays as it is, a waiting one waits anew, and one that ended without a result (a call that was
 * opened again, AI credits used up) gets another turn at the next end or proof.
 */
import { Prisma } from '@prisma/client';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import type { TenantTransaction } from '@/lib/db/tenant';
import { TOKEN_GRACE_SECONDS } from './call-tokens';
import { voiceProvenSql } from './confirmation';
import { voiceCaptureEnabled } from './flag';

export const VOICE_POSTCALL_JOB = 'voice.postcall';
/** The voice service may send missing turns until its token ends, TOKEN_GRACE_SECONDS after the call; then a minute for a slow one. */
const WAIT_FOR_TURNS_SECONDS = TOKEN_GRACE_SECONDS + 60;
const MAX_ATTEMPTS = 3;

export async function queuePostcallTx(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  if (!voiceCaptureEnabled() || !aiDeploymentEnabled()) return;
  await tx.$executeRaw(Prisma.sql`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    SELECT ${VOICE_POSTCALL_JOB}, c.account_id, jsonb_build_object('callId', c.id::text), 'voice-postcall:' || c.id::text,
      now() + make_interval(secs => ${WAIT_FOR_TURNS_SECONDS}::int), ${MAX_ATTEMPTS}::int
    FROM voice_calls c
    WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.ended_at IS NOT NULL AND c.answered_at IS NOT NULL
      AND ${voiceProvenSql('c')} AND c.end_reason IS DISTINCT FROM 'voicemail'
      AND NOT EXISTS (SELECT 1 FROM voice_call_summaries s WHERE s.account_id = c.account_id AND s.call_id = c.id)
    ON CONFLICT (dedupe_key) DO UPDATE SET status = 'pending', attempts = 0, run_at = EXCLUDED.run_at, lease_until = NULL, lease_token = NULL,
      last_error = NULL
    WHERE jobs.status <> 'running'`);
}
