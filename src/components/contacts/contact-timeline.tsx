'use client';

// A contact's activity from the event feed: orders, payments, bookings, form answers and deal
// moves, and their calls (WhatsApp v2.0-d, AI phone calls ca2-e, each while it is on), newest first, 30 at a time from GET /api/contacts/[id]/timeline (a viewer gets no order
// or payment events). One line per event with its time; "Show more" follows the cursor. It
// re-reads its first page when the chat's + menu records something for this contact.
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import {
  CalendarCheck, CalendarClock, CalendarX, ClipboardCheck, CreditCard, GitBranch, PackageCheck, ShoppingBag,
  ShoppingCart, Truck, Undo2, UserX, type LucideIcon,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { CallIcon } from '@/components/calls/call-history/call-line';
import { callSentence } from '@/components/calls/call-history/format';
import { VoiceCallIcon, VoiceCallLink, VoiceCallWords } from '@/components/voice/voice-call-line';
import { authFetch } from '@/lib/auth/client';
import type { DomainEventType } from '@/lib/events/types';
import type { TimelineItem, TimelinePage } from '@/lib/events/timeline';
import { formatMajor, formatMoney } from '@/lib/format/money';
import { CONTACT_RECORDS_CHANGED } from '@/lib/inbox/panel-reload';
import type { AnyCallListItem } from '@/lib/voice/call-list';
import { formatWhen } from './format';
import { ActivityRow, EmptyLine, MoreRow, ProfileSection } from './profile-section';

const ICONS: Record<DomainEventType, LucideIcon> = {
  'order.created': ShoppingBag,
  'order.paid': CreditCard,
  'order.shipped': Truck,
  'order.delivered': PackageCheck,
  'order.returned': Undo2,
  'payment.received': CreditCard,
  'form.submitted': ClipboardCheck,
  'deal.stage_changed': GitBranch,
  'cart.abandoned': ShoppingCart,
  'appointment.booked': CalendarCheck,
  'appointment.cancelled': CalendarX,
  'appointment.rescheduled': CalendarClock,
  'appointment.completed': CalendarCheck,
  'appointment.no_show': UserX,
};

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const num = (value: unknown) => (typeof value === 'number' ? value : null);

type Entry = { at: string; event: TimelineItem; call?: undefined } | { at: string; call: AnyCallListItem; event?: undefined };

/** Events and calls in one list, newest first; an event comes before a call of the same moment. */
export function mergeTimeline(events: readonly TimelineItem[], calls: readonly AnyCallListItem[]): Entry[] {
  const entries: Entry[] = [
    ...events.map((event): Entry => ({ at: event.occurred_at, event })),
    ...calls.map((call): Entry => ({ at: call.started_at, call })),
  ];
  // Nothing to merge: the feed's own order stays.
  return calls.length ? entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) : entries;
}

export function ContactTimeline({ contactId }: { contactId: string }) {
  const t = useTranslations('Contacts.activity');
  const tDates = useTranslations('Contacts.redesign');
  const tCall = useTranslations('Calls.line');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const [events, setEvents] = useState<TimelineItem[] | null>(null);
  const [calls, setCalls] = useState<AnyCallListItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const load = useCallback(async (after: string | null) => {
    setFailed(false);
    if (after) setLoadingMore(true);
    try {
      const query = after ? `?cursor=${encodeURIComponent(after)}` : '';
      const res = await authFetch(`/api/contacts/${encodeURIComponent(contactId)}/timeline${query}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const page = (await res.json()) as TimelinePage;
      setEvents((current) => (after && current ? [...current, ...page.events] : page.events));
      const found = [...(page.calls ?? []), ...(page.voice_calls ?? [])];
      setCalls((current) => (after ? [...current, ...found] : found));
      setCursor(page.next_cursor);
    } catch {
      setFailed(true);
    } finally {
      setLoadingMore(false);
    }
  }, [contactId]);

  useEffect(() => {
    // Fetches on mount; state is set after the response arrives.
    void load(null);
    const onChanged = (event: Event) => {
      if ((event as CustomEvent<{ contactId?: string }>).detail?.contactId === contactId) void load(null);
    };
    window.addEventListener(CONTACT_RECORDS_CHANGED, onChanged);
    return () => window.removeEventListener(CONTACT_RECORDS_CHANGED, onChanged);
  }, [load, contactId]);

  /** One line for an event, from its type and its ids-and-amounts data. */
  function describe(event: TimelineItem): string {
    const d = event.data;
    switch (event.type) {
      case 'payment.received': {
        const amount = formatMoney(num(d.amount_minor), text(d.currency));
        return amount ? t('events.payment_received_amount', { amount }) : t('events.payment_received');
      }
      case 'order.created': {
        const amount = formatMoney(num(d.total_minor), text(d.currency));
        return amount ? t('events.order_created_amount', { amount }) : t('events.order_created');
      }
      case 'deal.stage_changed': {
        const stage = text(d.stage_name);
        const value = formatMajor(num(d.value), text(d.currency));
        if (stage && value) return t('events.deal_stage_changed_value', { stage, value });
        return stage ? t('events.deal_stage_changed_named', { stage }) : t('events.deal_stage_changed');
      }
      case 'appointment.booked':
      case 'appointment.cancelled':
      case 'appointment.rescheduled':
      case 'appointment.completed':
      case 'appointment.no_show': {
        const service = text(d.service_name);
        const key = event.type.replace('.', '_');
        return service ? t(`events.${key}_named`, { service }) : t(`events.${key}`);
      }
      default:
        return t(`events.${event.type.replace('.', '_')}`);
    }
  }

  const orderHref = (event: TimelineItem) => {
    const orderId = text(event.data.order_id);
    return event.type.startsWith('order.') && orderId ? `/commerce/orders/${encodeURIComponent(orderId)}` : null;
  };

  return (
    <ProfileSection id="ct-activity" title={t('title')} area="contacts.profile.activity">
      {failed && !events ? (
        <div role="alert" className="px-4 py-3 text-[13px] text-muted-foreground">
          {t('failed')}{' '}
          <Button variant="link" size="sm" className="h-auto p-0" onClick={() => void load(null)}>{t('retry')}</Button>
        </div>
      ) : !events ? (
        <div aria-hidden className="space-y-3 px-4 py-3.5">
          <div className="h-9 animate-pulse rounded-lg bg-muted" />
          <div className="h-9 animate-pulse rounded-lg bg-muted" />
        </div>
      ) : events.length + calls.length === 0 ? (
        <EmptyLine>{t('empty')}</EmptyLine>
      ) : (
        <>
          <ul className="px-4 py-3.5">
            {mergeTimeline(events, calls).map(({ event, call }) => {
              if (call && 'kind' in call) {
                return (
                  <ActivityRow key={`call-${call.id}`} data-call-line={call.status} icon={<VoiceCallIcon call={call} className="size-3.5" />}
                    text={<><VoiceCallWords call={call} />{' '}<VoiceCallLink call={call} /></>} when={formatWhen(call.started_at, locale, timeZone, tDates)} />
                );
              }
              if (call) {
                return (
                  <ActivityRow key={`call-${call.id}`} data-call-line={call.status} icon={<CallIcon call={call} className="size-3.5" />}
                    text={callSentence(call, tCall)} when={formatWhen(call.started_at, locale, timeZone, tDates)} />
                );
              }
              const Icon = ICONS[event.type] ?? ShoppingBag;
              const href = orderHref(event);
              const line = describe(event);
              return (
                <ActivityRow key={event.id} icon={<Icon className="size-3.5" />}
                  text={href ? <Link href={href} className="hover:underline">{line}</Link> : line} when={formatWhen(event.occurred_at, locale, timeZone, tDates)} />
              );
            })}
          </ul>
          {failed && (
            <div role="alert" className="border-t border-separator px-4 py-3 text-[13px] text-muted-foreground">
              {t('failed')}{' '}
              <Button variant="link" size="sm" className="h-auto p-0" onClick={() => void load(cursor)}>{t('retry')}</Button>
            </div>
          )}
          {cursor && !failed && (
            <MoreRow disabled={loadingMore} onClick={() => void load(cursor)}>{t('loadMore')}</MoreRow>
          )}
        </>
      )}
    </ProfileSection>
  );
}
