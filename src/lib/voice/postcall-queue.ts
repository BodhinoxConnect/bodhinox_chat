/**
 * Queues voice.postcall for one call (ca2-a), in the transaction that ends or confirms it. The statement decides itself: only an
 * answered call that has ended, that the phone company confirmed where it must (confirmation.ts), and that was not read yet.
 * One job row per call: a waiting or running one stays as it is, and one that ended without a result (a call that was opened
 * again, AI credits used up) gets another turn at the next end or proof.
 */
import { Prisma } from '@prisma/client';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import type { TenantTransaction } from '@/lib/db/tenant';
import { voiceProvenSql } from './confirmation';
import { voiceCaptureEnabled } from './flag';

export const VOICE_POSTCALL_JOB = 'voice.postcall';
/** The voice service sends the turns its `finish` was missing right after it. */
const WAIT_FOR_TURNS_SECONDS = 120;
const MAX_ATTEMPTS = 3;

export async function queuePostcallTx(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  if (!voiceCaptureEnabled() || !aiDeploymentEnabled()) return;
  await tx.$executeRaw(Prisma.sql`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    SELECT ${VOICE_POSTCALL_JOB}, c.account_id, jsonb_build_object('callId', c.id::text), 'voice-postcall:' || c.id::text,
      now() + make_interval(secs => ${WAIT_FOR_TURNS_SECONDS}::int), ${MAX_ATTEMPTS}::int
    FROM voice_calls c
    WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.ended_at IS NOT NULL AND c.answered_at IS NOT NULL
      AND ${voiceProvenSql('c')}
      AND NOT EXISTS (SELECT 1 FROM voice_call_summaries s WHERE s.account_id = c.account_id AND s.call_id = c.id)
    ON CONFLICT (dedupe_key) DO UPDATE SET status = 'pending', attempts = 0, run_at = EXCLUDED.run_at, lease_until = NULL, lease_token = NULL,
      last_error = NULL
    WHERE jobs.status IN ('done', 'failed')`);
}
