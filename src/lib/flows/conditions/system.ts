// The `system` condition subject (Stage 5): facts the platform keeps about
// the run's contact and conversation (SYSTEM_FACTS in ../types).
//
//   ig_username          the contact's stored Instagram username on this
//                        conversation's Instagram account (lowercase, no @)
//   last_interaction_at  the day (YYYY-MM-DD, UTC) of the contact's last
//                        message in this conversation
//   window_open_until    the day (YYYY-MM-DD, UTC) the automated messaging
//                        window closes; missing when it is closed
//   subscribed           "true"/"false": not opted out on the run's channel
//                        (Instagram: instagram_opted_out_at and the contact-wide
//                        STOP; WhatsApp: the contact-wide STOP)
//   contact_id           the contact's id
//   returning            "true"/"false" (A05): the contact wrote to the
//                        workspace, in any chat, more than 24 hours before this
//                        run started, so later messages never change it. A
//                        hidden or deleted message does not count
//
// Dates are days so the existing ordering operators (before/after a date)
// compare them. Every read is scoped to the run's workspace and conversation;
// nothing is logged.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { instagramConfig } from '@/lib/instagram/config';
import { instagramWindow, STANDARD_WINDOW_MS } from '@/lib/instagram/window';
import type { ConversationChannel } from '@/lib/channels/capabilities';
import { runOpenedAt } from '@/lib/channels/sender';

/** The channels with facts of their own; a website chat reads the contact's WhatsApp ones (engine/crm.ts). */
type SystemChannel = Exclude<ConversationChannel, 'webchat'>;
import { SYSTEM_FACTS } from '../types';

interface SystemRun { id?: string; account_id: string; contact_id: string | null; conversation_id: string | null; started_at?: Date | string }

const RETURNING_AFTER_MS = 24 * 3_600_000;

const day = (value: Date | string | null | undefined): string | undefined => {
  if (!value) return undefined;
  const t = new Date(value);
  return Number.isFinite(t.getTime()) ? t.toISOString().slice(0, 10) : undefined;
};

/** Whether the contact may get automated messages on the channel, from stored consent fields. Pure. */
export function subscribedOn(channel: SystemChannel, contact: { opted_out_at?: unknown; instagram_opted_out_at?: unknown; messenger_opted_out_at?: unknown }): boolean {
  // v2.3-g: Messenger has a STOP of its own; a WhatsApp STOP counts there only when the workspace chose that, and then it is set here too.
  if (channel === 'messenger') return !contact.messenger_opted_out_at;
  if (contact.opted_out_at) return false;
  return channel === 'instagram' ? !contact.instagram_opted_out_at : true;
}

/** When the automated window closes, from the last customer message (null: closed or never opened). Pure. */
export function windowOpenUntil(channel: ConversationChannel, lastCustomerAt: Date | null, adReferralAt: Date | null, now: Date): Date | null {
  if (!lastCustomerAt && !adReferralAt) return null;
  if (channel === 'instagram') {
    const decision = instagramWindow({ lastCustomerAt, sender: 'automated', humanAgentEnabled: false, adReferralAt,
      ctdEnabled: instagramConfig()?.ctdWindowEnabled === true, now });
    return decision.allowed ? decision.closesAt : null;
  }
  if (!lastCustomerAt) return null;
  const closes = new Date(lastCustomerAt.getTime() + STANDARD_WINDOW_MS);
  return closes > now ? closes : null;
}

export async function systemSubject(run: SystemRun, key: string, channel: SystemChannel, now: Date = new Date()): Promise<string | undefined> {
  if (!(SYSTEM_FACTS as readonly string[]).includes(key)) return undefined;
  if (key === 'contact_id') return run.contact_id ?? undefined;
  if (!run.contact_id) return undefined;
  const { account_id: accountId, contact_id: contactId, conversation_id: conversationId } = run;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    if (key === 'subscribed') {
      const [row] = await tx.$queryRaw<{ opted_out_at: Date | null; instagram_opted_out_at: Date | null; messenger_opted_out_at: Date | null }[]>(Prisma.sql`
        SELECT opted_out_at, instagram_opted_out_at, messenger_opted_out_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`);
      return row ? String(subscribedOn(channel, row)) : undefined;
    }
    if (key === 'returning') {
      const started = new Date(run.started_at ?? NaN).getTime();
      if (!Number.isFinite(started)) return undefined;
      // One arm per channel: each reads that channel's own (account_id, contact_id) index, then the customer-message index.
      const [row] = await tx.$queryRaw<{ returning: boolean }[]>(Prisma.sql`
        SELECT EXISTS(SELECT 1 FROM conversations v JOIN messages m ON m.account_id=v.account_id AND m.conversation_id=v.id
          WHERE v.account_id=${accountId}::uuid AND ((v.channel='whatsapp' AND v.contact_id=${contactId}::uuid)
              OR (v.channel='instagram' AND v.contact_id=${contactId}::uuid) OR (v.channel='webchat' AND v.contact_id=${contactId}::uuid)
              OR (v.channel='messenger' AND v.contact_id=${contactId}::uuid))
            AND m.account_id=${accountId}::uuid AND m.sender_type='customer' AND m.created_at < ${new Date(started - RETURNING_AFTER_MS)}::timestamptz
            AND m.hidden_at IS NULL AND m.deleted_by_customer_at IS NULL) AS returning`);
      return String(row?.returning === true);
    }
    if (!conversationId) return undefined;
    if (key === 'ig_username') {
      const [row] = await tx.$queryRaw<{ username: string | null }[]>(Prisma.sql`
        SELECT i.username FROM conversations v
        JOIN contact_channel_identities i ON i.account_id=v.account_id AND i.contact_id=v.contact_id
          AND i.instagram_account_id=v.instagram_account_id AND i.channel='instagram'
        WHERE v.account_id=${accountId}::uuid AND v.id=${conversationId}::uuid AND v.contact_id=${contactId}::uuid`);
      const username = row?.username?.trim().replace(/^@/, '').toLowerCase();
      return username || undefined;
    }
    const [row] = await tx.$queryRaw<{ last_customer_at: Date | null; ad_referral_at: Date | null }[]>(Prisma.sql`
      SELECT max(m.created_at) AS last_customer_at,
        max(m.created_at) FILTER (WHERE upper(m.interactive_payload #>> '{ig,referral,source}')='ADS') AS ad_referral_at
      FROM messages m WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.sender_type='customer'`);
    const last = row?.last_customer_at ? new Date(row.last_customer_at) : null;
    if (key === 'last_interaction_at') return day(last);
    const ad = row?.ad_referral_at ? new Date(row.ad_referral_at) : null;
    return day(windowOpenUntil(channel, await runOpenedAt(tx, accountId, conversationId, channel === 'instagram' ? run.id : undefined, last), ad, now));
  }, getWorkerPrisma());
}
