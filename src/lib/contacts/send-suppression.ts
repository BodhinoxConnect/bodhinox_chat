// v1.1-i: the workspace's opt-out strength (consent_settings.opt_out_blocks) for automated WhatsApp sends. Server only.
//
// Checked at two points: every non-service automated message (whatsapp/bot-pause assertBotRepliesEnabled, kind
// 'automated') and every automated template, service ones included (automations/meta-send assertMaySend, kind
// 'utility'). It can only refuse more than the marketing rule at the older call sites, which stay as they are. Never
// refused here: service text (the opt-out confirmation, appointment replies), an agent's own reply, the public API,
// and any other channel than WhatsApp.
//
// A third gate, marketingOptedOut, does not depend on that switch or the strength: the shared template sender
// (automations/meta-send) never sends a MARKETING template to a contact who opted out, whatever its caller checked.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { sendSuppression, type OptOutBlocks } from './consent';
import { consentStatusV2Enabled } from './consent-status-flag';

/** Why an automated send must not go to this contact, or null. No query while the switch is off. */
export async function automatedConsentRefusal(accountId: string, target: { conversationId: string } | { contactId: string },
  kind: 'utility' | 'automated'): Promise<string | null> {
  if (!consentStatusV2Enabled()) return null;
  type Row = { opted_out_at: Date | null; opt_out_blocks: OptOutBlocks | null };
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => 'conversationId' in target
    ? tx.$queryRaw<Row[]>`SELECT c.opted_out_at, s.opt_out_blocks
        FROM conversations v JOIN contacts c ON c.account_id=v.account_id AND c.id=v.contact_id
        LEFT JOIN consent_settings s ON s.account_id=v.account_id
        WHERE v.account_id=${accountId}::uuid AND v.id=${target.conversationId}::uuid AND COALESCE(v.channel,'whatsapp')='whatsapp'`
    : tx.$queryRaw<Row[]>`SELECT c.opted_out_at, s.opt_out_blocks
        FROM contacts c LEFT JOIN consent_settings s ON s.account_id=c.account_id
        WHERE c.account_id=${accountId}::uuid AND c.id=${target.contactId}::uuid`, getWorkerPrisma());
  // A block is not passed: the senders already handle it.
  return row ? sendSuppression({ opted_out_at: row.opted_out_at?.toISOString() ?? null }, kind, row.opt_out_blocks ?? 'marketing') : null;
}

/** Whether the contact opted out of marketing. Always on: it reads the contact, not CONSENT_STATUS_V2_ENABLED. */
export async function marketingOptedOut(accountId: string, contactId: string): Promise<boolean> {
  const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ opted_out_at: Date | null }[]>`
    SELECT opted_out_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`, getWorkerPrisma());
  return row?.opted_out_at != null;
}
