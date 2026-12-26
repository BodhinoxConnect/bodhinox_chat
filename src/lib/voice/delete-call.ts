/**
 * Deletes one AI call for good (ca1-a): the way to erase a call that no contact erasure can find, such as a withheld
 * number (docs/runbooks/data-requests.md). Turns, events and metrics go by cascade; the audio loses its call and goes
 * with the hourly retention sweep. Its events in the feed go here (ca2-e). The app role cannot delete calls, so this runs as the worker, inside withTenant.
 */
import { Prisma } from '@prisma/client';
import { requirePermission } from '@/lib/auth/permissions';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { removeCallEventsTx } from '@/lib/voice/call-ended';
import { voiceCallVisibleSql } from '@/lib/voice/call-list';
import { noteRemovedCalls } from '@/lib/voice/removed-calls';

const VISIBLE = Prisma.raw(voiceCallVisibleSql('c'));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class VoiceCallDeleteError extends Error {
  constructor(readonly code: 'not_found' | 'call_running', readonly status: 404 | 409) {
    super(code);
    this.name = 'VoiceCallDeleteError';
  }
}

/**
 * `ctx` is the signed-in member. Throws ForbiddenError without voice.settings (admin or owner). A call the member may not see
 * is not found: only a custom role can manage calls without seeing every chat.
 */
export async function deleteVoiceCall(ctx: TenantContext & { userId: string }, callId: string): Promise<void> {
  await requirePermission(ctx, 'voice.settings');
  if (!UUID.test(callId)) throw new VoiceCallDeleteError('not_found', 404);
  await withTenant(ctx, async (tx) => {
    // The contact first, as a merge and an erasure lock them. Read again after each wait: a merge may have moved the call.
    const contactOf = async () => (await tx.$queryRaw<{ id: string | null }[]>`SELECT contact_id::text AS id FROM voice_calls
      WHERE account_id = ${ctx.accountId}::uuid AND id = ${callId}::uuid`)[0]?.id ?? null;
    let locked: string | null = null;
    for (let next = await contactOf(); next && next !== locked; next = await contactOf()) {
      await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id = ${ctx.accountId}::uuid AND id = ${next}::uuid FOR KEY SHARE`;
      locked = next;
    }
    // Locked before the check, so the call cannot be reopened between the check and the delete.
    const [call] = await tx.$queryRaw<{ ended: boolean }[]>`SELECT c.ended_at IS NOT NULL AS ended FROM voice_calls c
      WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${callId}::uuid AND ${VISIBLE} FOR UPDATE OF c`;
    // A call the sweep closed can still be talking: its token then holds a live-call slot, as the line limit counts it.
    const talking = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_call_tokens
      WHERE account_id = ${ctx.accountId}::uuid AND call_id = ${callId}::uuid AND slot_until > now() LIMIT 1`;
    if (!call) throw new VoiceCallDeleteError('not_found', 404);
    if (!call.ended || talking.length) throw new VoiceCallDeleteError('call_running', 409);
    const which = Prisma.sql`c.account_id = ${ctx.accountId}::uuid AND c.id = ${callId}::uuid`;
    await noteRemovedCalls(tx, which);
    await removeCallEventsTx(tx, which);
    // As contact erasure does: a "Try again" of the CRM log would find no call and stay open.
    await tx.$executeRaw`DELETE FROM crm_sync_log WHERE account_id = ${ctx.accountId}::uuid AND kind = 'call_log' AND subject_id = ${callId}::uuid`;
    // ca2-b: a task of a known caller is work of its own. An unknown caller's goes with the call: it holds their words, and no way to them is left.
    await tx.$executeRaw`UPDATE tasks SET voice_call_id = NULL WHERE account_id = ${ctx.accountId}::uuid AND voice_call_id = ${callId}::uuid AND contact_id IS NOT NULL`;
    await tx.$executeRaw`DELETE FROM voice_calls WHERE account_id = ${ctx.accountId}::uuid AND id = ${callId}::uuid`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, 'voice.call.deleted', ${callId.toLowerCase()}, '{}'::jsonb)`;
  }, getWorkerPrisma());
}
