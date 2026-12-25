/**
 * A call that is erased or deleted before Plivo's report of it was matched (ca1-d). The report still comes and finds no call,
 * and would raise the alert "a call reached Plivo and we never saw it". So the removal leaves a note where the reports are
 * kept, and goes with them after 30 days: our call's id, the line and the time, never the caller's number. voice.status
 * (provider-status.ts) ends a report that fits a note as 'erased'. A note has the call's own id as `call_uuid`, and no
 * `line_id`: it is not Plivo's word, so it must never count as the record that lets a line become active (lines.ts).
 */
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';

/** Run it as the worker, in the transaction of the delete and before it. `which` selects rows of voice_calls `c`, with their workspace. */
export async function noteRemovedCalls(tx: TenantTransaction, which: Prisma.Sql): Promise<void> {
  // Plivo's report of an older call has come long ago [assumed].
  await tx.$executeRaw`INSERT INTO voice_webhook_receipts(source, dedupe_key, call_uuid, direction, line_number, initiated_at, ended_at, outcome, processed_at, call_id)
    SELECT 'record', encode(sha256(convert_to('removed:' || c.id::text, 'UTF8')), 'hex'), c.id::text, 'inbound', l.phone_number, c.started_at,
      COALESCE(c.ended_at, now()), 'erased', now(), c.id
    FROM voice_calls c JOIN voice_lines l ON l.account_id = c.account_id AND l.id = c.line_id
    WHERE ${which} AND c.channel = 'pstn' AND c.direction = 'inbound' AND c.provider_confirmed_at IS NULL AND c.started_at > now() - interval '7 days'
    ON CONFLICT (dedupe_key) DO NOTHING`;
}
