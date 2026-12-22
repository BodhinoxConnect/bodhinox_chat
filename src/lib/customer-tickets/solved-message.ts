/**
 * The "your ticket is solved" WhatsApp message (v2.2-e): the 'tickets.solved_message' job for one ticket_customer_notices
 * row, which a member asked for while solving the ticket. At most one message per ticket and status change:
 *  - the notice is claimed in one transaction, and the send runs under the intent ticket-solved:<ticket>:<change>;
 *  - only free text inside the open 24-hour window, only WhatsApp, never to a contact who opted out or is blocked;
 *  - an unclear outcome leaves the notice 'unknown' and is never sent again by itself. An admin settles it in Settings > Needs
 *    review: "was sent" accepts the intent, "send again" retires it, and either queues this job once more.
 * The message text is the workspace's own. Text, subject, number and phone are never logged.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { sendSuppression } from '@/lib/contacts/consent';
import { customerTicketsEnabled } from './flag';
import { renderSolvedMessage } from './settings';
import type { TicketNoticeReason, TicketNoticeStatus } from './types';

const WINDOW_MS = 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ticketSolvedIntentKey = (ticketId: string, eventId: string) => `ticket-solved:${ticketId}:${eventId}`;

export interface SolvedNoticeFacts {
  switchOn: boolean;
  /** The setting is on and has a text. */
  settingOn: boolean;
  ticketStatus: string;
  chat: { channel: string } | null;
  contact: { opted_out_at: string | null; blocked_at: string | null } | null;
  /** The demo workspace, or one whose replies a platform admin stopped. */
  workspaceBlocked: boolean;
  lastCustomerAt: Date | null;
  now: Date;
}

/** Why the message must not go, or null when it may; the first failing rule wins. */
export function decideSolvedNotice(f: SolvedNoticeFacts): TicketNoticeReason | null {
  if (!f.switchOn) return 'switch_off';
  if (!f.settingOn) return 'setting_off';
  if (f.ticketStatus !== 'solved') return 'reopened';
  if (!f.chat) return 'no_chat';
  if (f.chat.channel !== 'whatsapp') return 'channel';
  if (!f.contact) return 'contact';
  if (sendSuppression(f.contact)) return 'blocked';
  if (f.workspaceBlocked) return 'workspace';
  if (!f.lastCustomerAt || f.now.getTime() - f.lastCustomerAt.getTime() >= WINDOW_MS) return 'window_closed';
  return null;
}

interface Notice { id: string; ticket_id: string; event_id: string; conversation_id: string; requested_by: string | null; status: TicketNoticeStatus }
interface Send { conversationId: string; contactId: string; text: string; requestedBy: string | null }

/** The decision on the rows as they are now; a send's text is the setting's current one. */
async function decide(tx: TenantTransaction, accountId: string, notice: Notice): Promise<TicketNoticeReason | Send> {
  const { manualRepliesBlockedIn } = await import('@/lib/platform/lifecycle');
  const [settings] = await tx.$queryRaw<{ enabled: boolean; text: string | null }[]>`SELECT solved_message_enabled AS enabled, solved_message_text AS text
    FROM ticket_settings WHERE account_id=${accountId}::uuid`;
  // Reopened and solved again meanwhile: the later change has its own notice, so the customer is told once.
  const [ticket] = await tx.$queryRaw<{ number: number; status: string }[]>`SELECT t.number,
      CASE WHEN EXISTS (SELECT 1 FROM ticket_events e JOIN ticket_events later ON later.account_id=e.account_id AND later.ticket_id=e.ticket_id
        AND later.kind='status' AND later.created_at > e.created_at WHERE e.account_id=t.account_id AND e.id=${notice.event_id}::uuid) THEN 'changed' ELSE t.status END AS status
    FROM tickets t WHERE t.account_id=${accountId}::uuid AND t.id=${notice.ticket_id}::uuid`;
  const [chat] = await tx.$queryRaw<{ channel: string; contact_id: string | null; last_customer_at: Date | null }[]>`
    SELECT COALESCE(c.channel, 'whatsapp') AS channel, c.contact_id::text AS contact_id,
      (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer') AS last_customer_at
    FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.id=${notice.conversation_id}::uuid`;
  const [contact] = chat?.contact_id ? await tx.$queryRaw<{ opted_out_at: Date | null; blocked_at: Date | null }[]>`
    SELECT opted_out_at, blocked_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${chat.contact_id}::uuid` : [];
  const reason = decideSolvedNotice({
    switchOn: customerTicketsEnabled(),
    settingOn: settings?.enabled === true && Boolean(settings.text?.trim()),
    // Gone with its notice: nothing to say.
    ticketStatus: ticket?.status ?? 'closed',
    chat: chat ?? null,
    contact: contact ? { opted_out_at: contact.opted_out_at?.toISOString() ?? null, blocked_at: contact.blocked_at?.toISOString() ?? null } : null,
    workspaceBlocked: await manualRepliesBlockedIn(tx, accountId),
    lastCustomerAt: chat?.last_customer_at ?? null,
    now: new Date(),
  });
  return reason ?? { conversationId: notice.conversation_id, contactId: chat.contact_id as string, text: renderSolvedMessage(settings.text as string, ticket.number),
    requestedBy: notice.requested_by };
}

/** 'sent' is final. A worker that lost the race ('sending' only) never overwrites the outcome of the one that sent. */
async function settle(tx: TenantTransaction, accountId: string, noticeId: string, status: TicketNoticeStatus, reason: TicketNoticeReason | null = null,
  onlySending = false): Promise<void> {
  await tx.$executeRaw`UPDATE ticket_customer_notices SET status=${status}, reason=${reason}, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${noticeId}::uuid AND status<>'sent' AND (${onlySending}=false OR status='sending')`;
}

/** Returns the notice's outcome, or null when there was nothing to do. Throws only when nothing was sent (the job retries). */
export async function runTicketSolvedMessage(accountId: string, payload: Record<string, unknown>): Promise<TicketNoticeStatus | null> {
  const { noticeId } = payload;
  if (typeof noticeId !== 'string' || !UUID.test(noticeId)) throw new Error('Invalid ticket solved message payload');
  const owner = { accountId, role: 'owner' as const };
  const claimed = await withTenant(owner, async (tx): Promise<{ notice: Notice; send: Send } | TicketNoticeStatus | null> => {
    const [notice] = await tx.$queryRaw<Notice[]>`SELECT id::text AS id, ticket_id::text AS ticket_id, event_id::text AS event_id,
        conversation_id::text AS conversation_id, requested_by::text AS requested_by, status FROM ticket_customer_notices
      WHERE account_id=${accountId}::uuid AND id=${noticeId}::uuid AND status IN ('pending','sending','unknown') FOR UPDATE SKIP LOCKED`;
    if (!notice) return null;
    // An earlier run already claimed the send: its intent decides, never a fresh decision. An 'unknown' notice without an
    // intent is one an admin cleared for another send.
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${ticketSolvedIntentKey(notice.ticket_id, notice.event_id)}`}`;
    if (intent) {
      const outcome = intent.status === 'accepted' ? 'sent' : intent.status === 'failed' ? 'failed' : 'unknown';
      await settle(tx, accountId, notice.id, outcome, outcome === 'failed' ? 'provider_rejected' : null);
      return outcome;
    }
    const plan = await decide(tx, accountId, notice);
    if (typeof plan === 'string') {
      await settle(tx, accountId, notice.id, 'skipped', plan);
      return 'skipped';
    }
    await settle(tx, accountId, notice.id, 'sending');
    return { notice, send: plan };
  }, getWorkerPrisma());
  if (claimed === null || typeof claimed === 'string') return claimed;

  const { notice, send } = claimed;
  const [{ dispatchOnce, NotDispatchedError, refusedBeforeProvider, UncertainDispatchError }, { engineSendText }, { isConsentSuppressed }, { MetaApiError }] = await Promise.all([
    import('@/lib/jobs/dispatch'), import('@/lib/automations/meta-send'), import('@/lib/whatsapp/bot-pause-error'), import('@/lib/whatsapp/meta-api'),
  ]);
  const done = async (status: TicketNoticeStatus, reason: TicketNoticeReason | null = null, onlySending = false) => {
    await withTenant(owner, (tx) => settle(tx, accountId, notice.id, status, reason, onlySending), getWorkerPrisma());
    return status;
  };
  const userId = await senderId(accountId, send.requestedBy);
  // The last check, just before the provider call: the same decision read again, so a ticket reopened, a customer who opted
  // out or a window that closed meanwhile gets nothing.
  let stoodDown: TicketNoticeReason | null = null;
  const beforeSend = async () => {
    const again = await withTenant(owner, (tx) => decide(tx, accountId, notice), getWorkerPrisma());
    if (typeof again !== 'string' && again.contactId === send.contactId) return;
    stoodDown = typeof again === 'string' ? again : 'contact';
    throw new NotDispatchedError('The ticket message is no longer due');
  };
  // Until beforeSend has passed nothing can have reached WhatsApp (no connected number, no address, a failed read).
  let mayHaveLeft = false, notSent = false;
  try {
    await dispatchOnce(accountId, ticketSolvedIntentKey(notice.ticket_id, notice.event_id), () => engineSendText({
      accountId, userId, conversationId: send.conversationId, contactId: send.contactId, text: send.text, serviceMessage: true,
      beforeSend: async () => { await beforeSend(); mayHaveLeft = true; },
    }).catch((error: unknown) => {
      if (mayHaveLeft || refusedBeforeProvider(error)) throw error;
      notSent = true;
      throw new NotDispatchedError('The ticket message could not be sent');
    }));
  } catch (error) {
    if (stoodDown) return done('skipped', stoodDown);
    if (notSent) return done('failed', 'not_sent');
    // Kept for review, never sent again by itself.
    if (error instanceof UncertainDispatchError) return done('unknown', null, true);
    if (refusedBeforeProvider(error) || isConsentSuppressed(error) || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500))
      return done('failed', 'provider_rejected');
    throw error;
  }
  return done('sent');
}

/** The member who asked, while still in the workspace; else its audit user (as for the other automatic messages). */
async function senderId(accountId: string, requestedBy: string | null): Promise<string> {
  if (requestedBy) {
    const [member] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text AS user_id
      FROM account_memberships WHERE account_id=${accountId}::uuid AND user_id=${requestedBy}::uuid`, getWorkerPrisma());
    if (member) return member.user_id;
  }
  const [{ resolveAuditUserId }, { createAdminClient }] = await Promise.all([import('@/lib/api/v1/contacts'), import('@/lib/data/admin')]);
  return resolveAuditUserId(createAdminClient({ accountId, role: 'owner' }), accountId);
}
