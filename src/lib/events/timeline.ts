import { hasMinRole } from '@/lib/auth/roles';
import { listContactCallsBetween, type CallListItem } from '@/lib/calls/call-list';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { paymentEventTriggersEnabled } from './payment-events-flag';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { decodeTimelineCursor, listContactEvents } from './store';
import { CALL_SUBJECT_KINDS, type DomainEventData, type DomainEventType, type DomainSubjectKind } from './types';

/**
 * A contact's timeline from the event feed (GET /api/contacts/[id]/timeline), a page at a time.
 * Contacts are visible to every member of the workspace (agent visibility limits conversations,
 * not contacts); a viewer, who may not read orders or payments, gets the other events only, the
 * same split as the chat panel's summary (src/lib/contacts/commerce-summary.ts). Deal events need the area Deals
 * (`seesDeals`).
 *
 * WhatsApp calls (v2.0-d, while WHATSAPP_CALLING_ENABLED is on) are read from whatsapp_calls for the page's
 * time window, not from the feed, and only those the member may see (src/lib/calls/call-list.ts). The feed's
 * own call events (v2.0-g) are for webhooks and are always left out here, or a call would show twice.
 */

export interface TimelineItem {
  id: string;
  type: DomainEventType;
  occurred_at: string;
  subject: { kind: DomainSubjectKind; id: string };
  data: DomainEventData;
}

export interface TimelinePage {
  events: TimelineItem[];
  /** WhatsApp calls within this page's window, newest first (at most 100); no key at all while calling is off. */
  calls?: CallListItem[];
  next_cursor: string | null;
}

/** Subjects a viewer may not read (orders, returns, payments and carts are agent-and-above). */
const COMMERCE_KINDS: readonly DomainSubjectKind[] = ['order', 'order_return', 'payment', 'payment_link', 'refund', 'cart', 'commerce_event'];
/** The subjects of payment.failed and refund.completed, and of no other event: hidden while their switch is off. */
const PAYMENT_SWITCH_KINDS: readonly DomainSubjectKind[] = ['payment_link', 'refund'];

export class TimelineCursorError extends Error {
  constructor() { super('invalid_cursor'); this.name = 'TimelineCursorError'; }
}

/** The page, or null when the contact is not in this workspace. Throws TimelineCursorError for a malformed cursor. */
export async function contactTimeline(ctx: TenantContext, contactId: string, rawCursor: string | null, seesDeals = true): Promise<TimelinePage | null> {
  const cursor = decodeTimelineCursor(rawCursor);
  if (rawCursor && !cursor) throw new TimelineCursorError();
  const excludeKinds = [
    ...(ctx.role && hasMinRole(ctx.role, 'agent') ? [] : COMMERCE_KINDS), ...CALL_SUBJECT_KINDS,
    ...(paymentEventTriggersEnabled() ? [] : PAYMENT_SWITCH_KINDS), ...(seesDeals ? [] : ['deal' as const]),
  ];
  return withTenant(ctx, async (tx) => {
    const found = await tx.$queryRaw<{ ok: number }[]>`
      SELECT 1 AS ok FROM contacts WHERE account_id=${ctx.accountId}::uuid AND id=${contactId}::uuid`;
    if (!found.length) return null;
    const page = await listContactEvents(tx, ctx.accountId, contactId, cursor, undefined, { excludeKinds });
    // This page's window: from its last event (the next page's position) up to where the previous page stopped, so a
    // call at a boundary time is on the earlier page only.
    const end = decodeTimelineCursor(page.nextCursor);
    const calls = callingEnabled()
      ? await listContactCallsBetween(tx, ctx, contactId, { before: cursor ? new Date(cursor.at) : null, after: end ? new Date(end.at) : null })
      : null;
    return {
      events: page.events.map((row) => ({
        id: row.id,
        type: row.type,
        occurred_at: new Date(row.occurred_at).toISOString(),
        subject: { kind: row.subject_kind, id: row.subject_id },
        data: row.data,
      })),
      ...(calls ? { calls } : {}),
      next_cursor: page.nextCursor,
    };
  });
}
