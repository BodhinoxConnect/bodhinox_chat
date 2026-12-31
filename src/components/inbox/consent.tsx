'use client';

import { useId, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { BellOff, CheckCircle2, ChevronDown, CircleDashed, Loader2, ShieldCheck, ShieldOff, ShieldQuestion } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { useConsentV2 } from '@/hooks/use-consent-v2';
import type { ConsentEvent } from '@/lib/contacts/consent-events';
import { consentView, type ConsentStatus } from '@/lib/contacts/consent-view';
import type { Contact } from '@/types';
import { cn } from '@/lib/utils';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

const CHIP: Record<ConsentStatus, string> = {
  opted_in: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  opted_out: 'bg-red-500/10 text-red-700 dark:text-red-300',
  none: 'bg-muted text-muted-foreground',
};
const ICON = { opted_in: CheckCircle2, opted_out: BellOff, none: CircleDashed } as const;
const TILE: Record<ConsentStatus, string> = {
  opted_in: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
  opted_out: 'bg-red-500/10 text-red-600 dark:text-red-400',
  none: 'bg-muted text-muted-foreground',
};
const TILE_ICON = { opted_in: ShieldCheck, opted_out: ShieldOff, none: ShieldQuestion } as const;
const LABEL = { opted_in: 'optedIn', opted_out: 'optedOut', none: 'none' } as const;

/** A small consent pill: Opted in / Opted out / No opt-in. */
export function ConsentChip({ contact, className, trailing }: { contact: Partial<Contact> | null | undefined; className?: string; trailing?: ReactNode }) {
  const t = useTranslations('Inbox.consent');
  const { status } = consentView(contact);
  const Icon = ICON[status];
  return (
    <span
      data-consent={status}
      className={cn('inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium', CHIP[status], className)}
    >
      <Icon className="size-3" aria-hidden />
      {t(LABEL[status])}
      {trailing}
    </span>
  );
}

type ConsentFields = Pick<Contact, 'opted_out_at' | 'opt_out_source' | 'opted_in_at' | 'opt_in_source'>;

interface ConsentSectionProps {
  contact: Contact;
  canEdit: boolean;
  onChanged: (fields: ConsentFields) => void;
}

/**
 * WhatsApp consent in the contact panel: the current state, since when and how,
 * and the agent's opt-in / opt-out. Recording an opt-in asks for confirmation,
 * since it allows templates and broadcasts to this customer.
 */
export function ConsentSection({ contact, canEdit, onChanged }: ConsentSectionProps) {
  const t = useTranslations('Inbox.consent');
  const format = useFormatter();
  const view = consentView(contact);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // Keyboard focus follows the confirm step: into it, back to Record opt-in on cancel,
  // and to the section heading once the change is saved (its buttons change).
  const headingRef = useRef<HTMLHeadingElement>(null);
  const optInRef = useRef<HTMLButtonElement>(null);
  const yesRef = useRef<HTMLButtonElement>(null);
  const openConfirm = () => {
    flushSync(() => setConfirming(true));
    yesRef.current?.focus();
  };
  const cancelConfirm = () => {
    flushSync(() => setConfirming(false));
    optInRef.current?.focus();
  };

  const change = async (state: 'opted_in' | 'opted_out') => {
    setBusy(true);
    try {
      const res = await authFetch(`/api/contacts/${encodeURIComponent(contact.id)}/consent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state }),
      });
      if (!res.ok) throw new Error('consent');
      const data = (await res.json()) as { contact: ConsentFields };
      flushSync(() => {
        onChanged(data.contact);
        setConfirming(false);
      });
      headingRef.current?.focus();
      toast.success(t('updated', { status: t(LABEL[consentView(data.contact).status]) }));
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };

  const sourceKey = view.source ? (`${view.status === 'opted_out' ? 'out' : 'in'}.${view.source}` as const) : null;
  const caption = view.at
    ? t('since', {
        when: format.dateTime(new Date(view.at), { dateStyle: 'medium' }),
        how: sourceKey ? t(`source.${sourceKey}`) : t('source.unknown'),
      })
    : t('noneYet');
  const Icon = TILE_ICON[view.status];

  const menuItems = (
    <DropdownMenuContent align="end">
      {view.status !== 'opted_in' && (
        <DropdownMenuItem onClick={() => setTimeout(openConfirm, 0)}>
          <CheckCircle2 className="size-4" aria-hidden />
          {t('recordOptIn')}
        </DropdownMenuItem>
      )}
      {view.status !== 'opted_out' && (
        <DropdownMenuItem variant="destructive" onClick={() => void change('opted_out')}>
          <BellOff className="size-4" aria-hidden />
          {t('optOut')}
        </DropdownMenuItem>
      )}
    </DropdownMenuContent>
  );
  const confirmBox = canEdit && confirming ? (
    <div role="group" aria-label={t('recordOptIn')} aria-describedby="consent-confirm-text" className={'bg-muted/60 mt-3 rounded-xl p-3'}>
      <p id="consent-confirm-text" className="text-[13px] leading-5">{t('confirmOptIn')}</p>
      <div className="mt-2.5 flex gap-2">
        <button
          ref={yesRef}
          type="button"
          disabled={busy}
          onClick={() => void change('opted_in')}
          className="bg-primary text-primary-foreground inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold disabled:opacity-60"
        >
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {t('confirm')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={cancelConfirm}
          className="hover:bg-muted inline-flex h-8 items-center rounded-full px-3 text-[13px] font-medium"
        >
          {t('cancel')}
        </button>
      </div>
    </div>
  ) : null;

  // One settings row, like the panel's section headers: a small tile, the title with its
  // since-when line, and the state on the right as the menu for changing it. Recording an
  // opt-in still asks for confirmation below.
  return (
    <section aria-labelledby="consent-title" data-consent-section={view.status} data-support-area="inbox.contact-sidebar.consent">
      <div className="flex min-h-9 min-w-0 items-center gap-2">
        <span aria-hidden className={cn('flex size-6 shrink-0 items-center justify-center rounded-md', TILE[view.status])}>
          <Icon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 id="consent-title" ref={headingRef} tabIndex={-1} className="text-[13px] leading-[18px] font-semibold outline-none" title={t(`hint.${view.status}`)}>
            {t('title')}
          </h3>
          <p className="text-muted-foreground text-[11px] leading-4">{caption}</p>
        </div>
        {canEdit && !confirming ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              ref={optInRef}
              disabled={busy}
              aria-label={`${t('title')}: ${t(LABEL[view.status])}`}
              className="inline-flex shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
            >
              <ConsentChip contact={contact} className="h-6 pe-1.5" trailing={<ChevronDown className="size-3 opacity-60" aria-hidden />} />
            </DropdownMenuTrigger>
            {menuItems}
          </DropdownMenu>
        ) : (
          <ConsentChip contact={contact} className="h-6" />
        )}
      </div>
      {confirmBox}
      <ConsentHistory key={[contact.id, contact.opted_out_at, contact.opted_in_at, contact.messenger_opted_out_at, contact.messenger_opted_in_at].join(':')} contactId={contact.id} />
    </section>
  );
}

/**
 * v1.1-i: every recorded change of the contact's consent on all channels, closed until asked for (GET
 * /api/contacts/[id]/consent/events). Nothing while CONSENT_STATUS_V2_ENABLED is off. Give it a key that changes
 * with the contact's consent, so a change shows.
 */
export function ConsentHistory({ contactId }: { contactId: string }) {
  const t = useTranslations('Inbox.consent.events');
  const enabled = useConsentV2();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<ConsentEvent[] | null>(null);
  const [gone, setGone] = useState(false);
  if (!enabled || gone) return null;

  const toggle = async () => {
    setOpen(!open);
    if (open || events) return;
    try {
      const res = await authFetch(`/api/contacts/${encodeURIComponent(contactId)}/consent/events`, { cache: 'no-store' });
      if (res.status === 404) return setGone(true);
      if (!res.ok) throw new Error('history');
      setEvents(((await res.json()) as { events: ConsentEvent[] }).events);
    } catch {
      setOpen(false);
      toast.error(t('loadFailed'));
    }
  };

  return (
    <div className="mt-1.5">
      <button type="button" aria-expanded={open} aria-controls={listId} onClick={() => void toggle()}
        className="text-muted-foreground hover:text-foreground inline-flex min-h-8 items-center gap-1 rounded-md text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
        <ChevronDown className={cn('size-3 transition-transform', !open && '-rotate-90')} aria-hidden />
        {t('title')}
      </button>
      <div id={listId} hidden={!open}>
        {open && !events && <Loader2 className="text-muted-foreground size-3.5 animate-spin" aria-hidden />}
        {events && <ConsentEventList events={events} />}
      </div>
    </div>
  );
}

export function ConsentEventList({ events }: { events: ConsentEvent[] }) {
  const t = useTranslations('Inbox.consent.events');
  const format = useFormatter();
  if (events.length === 0) return <p className="text-muted-foreground text-xs">{t('empty')}</p>;
  return (
    <ul className="divide-border divide-y">
      {events.map((event) => (
        <li key={event.id} className="flex items-start gap-2 py-1.5 text-xs">
          <div className="min-w-0 flex-1">
            <p className="text-foreground">{t(`channel.${event.channel}`)} · {t(`kind.${event.kind}`)}</p>
            <p className="text-muted-foreground">
              {format.dateTime(new Date(event.created_at), { dateStyle: 'medium', timeStyle: 'short' })} · {t(`source.${event.source}`)}
              {event.policy_version && <> · {t('policyVersion', { version: event.policy_version })}</>}
            </p>
          </div>
          <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium', CHIP[event.state === 'unknown' ? 'none' : event.state])}>
            {t(`state.${event.state}`)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Above the composer when the customer has opted out: what is still allowed. */
export function OptedOutBanner({ contact }: { contact: Partial<Contact> | null | undefined }) {
  const t = useTranslations('Inbox.consent');
  const format = useFormatter();
  const view = consentView(contact);
  if (view.status !== 'opted_out' || !view.at) return null;
  return (
    <div
      role="status"
      data-opted-out-banner
      className="mx-3 mb-2 flex items-start gap-2 rounded-xl bg-red-500/8 px-3.5 py-2.5 text-[13px] leading-5 text-red-800 @2xl:mx-6 dark:text-red-200"
    >
      <BellOff className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>
        {t('banner', {
          when: format.dateTime(new Date(view.at), { dateStyle: 'medium' }),
          how: view.source ? t(`source.out.${view.source}`) : t('source.unknown'),
        })}
      </span>
    </div>
  );
}
