/**
 * Tells owners and admins to open an ended AI phone call in which the caller may have spoken of an emergency (ca2-e). A help, not a promise:
 * the word lists are not complete, and during the call only the agent's own sentence helps.
 *
 * The notice is fixed text without a name, number, topic or reason, because it also goes out by email and push. Nothing is logged or
 * audited, and an error says nothing about the call.
 *
 * Runs outside the call's own transactions, so a failure never stops a call from ending: from the event of the ended call
 * (events/dispatch.ts), and again when the call is read (postcall.ts), for turns that came late and for what the model found.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { createNotification } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { voiceProvenSql } from './confirmation';
import { voiceSensitive } from './safety/sensitive';

/** Once per call and person, however often it runs. `danger`: the reading model said so, and the words are not searched. */
export async function alertEmergency(accountId: string, callId: string, danger = false): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      let [call] = await tx.$queryRaw<{ contact_id: string | null }[]>`SELECT c.contact_id::text AS contact_id FROM voice_calls c
        WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.ended_at IS NOT NULL AND c.channel <> 'web_test' AND ${voiceProvenSql('c')}`;
      // Nothing else ties the notice of an unknown caller to the call: without the lock, an erasure or delete that ends in between would leave
      // it behind. Never for a call with a contact: an erasure holds the contact and waits for the call, and the notice waits for the contact.
      if (call?.contact_id === null) [call] = await tx.$queryRaw<{ contact_id: string | null }[]>`SELECT contact_id::text AS contact_id FROM voice_calls
        WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid FOR KEY SHARE`;
      if (!call) return;
      if (!danger) {
        const said = await tx.$queryRaw<{ content: string }[]>`SELECT content FROM voice_call_turns
          WHERE account_id = ${accountId}::uuid AND call_id = ${callId}::uuid AND speaker = 'caller'`;
        if (!said.some(({ content }) => voiceSensitive(content).includes('emergency_self_harm'))) return;
      }
      await createNotification(tx, {
        accountId, userIds: await workspaceAdmins(tx, accountId), event: 'handoff_unassigned',
        title: 'An AI phone call needs a person', body: 'Please open the call and read it now.', link: `/inbox/calls/ai/${callId}`,
        // Read back by removeCallEventsTx.
        dedupeKey: `voice-alert:${callId}`, contactId: call.contact_id,
      });
    }, getWorkerPrisma());
  } catch {
    // A driver's message can hold the values of its statement.
    throw new Error('voice_call_check_failed');
  }
}
