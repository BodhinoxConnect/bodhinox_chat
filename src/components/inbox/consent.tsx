'use client';

import { useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { BellOff, CheckCircle2, ChevronDown, CircleDashed, Loader2, ShieldCheck, ShieldOff, ShieldQuestion } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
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
  /** Only the state chip (its menu and the confirm step), for the panel's status row. */
  compact?: boolean;
}

/**
 * WhatsApp consent in the contact panel: the current state, since when and how,
 * and the agent's opt-in / opt-out. Recording an opt-in asks for confirmation,
 * since it allows templates and broadcasts to this customer.
 */
export function ConsentSection({ contact, canEdit, onChanged, compact = false }: ConsentSectionProps) {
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
    <DropdownMenuContent align={compact ? 'start' : 'end'}>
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
    <div role="group" aria-label={t('recordOptIn')} aria-describedby="consent-confirm-text" className={cn('bg-muted/60 rounded-xl p-3', compact ? 'basis-full' : 'mt-3')}>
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

  // The status row's chip: "Opted in ▾", the since-when on hover; the menu changes it.
  if (compact) {
    const chip = 'h-7 gap-1.5 px-2.5 text-[12px]';
    return (
      <section aria-labelledby="consent-title" data-consent-section={view.status} className="contents">
        <h3 id="consent-title" ref={headingRef} tabIndex={-1} className="sr-only">{t('title')}</h3>
        {canEdit && !confirming ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              ref={optInRef}
              disabled={busy}
              aria-label={`${t('title')}: ${t(LABEL[view.status])}`}
              title={`${t('title')} · ${caption}`}
              className="inline-flex shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
            >
              <ConsentChip contact={contact} className={chip} trailing={<ChevronDown className="size-3 opacity-60" aria-hidden />} />
            </DropdownMenuTrigger>
            {menuItems}
          </DropdownMenu>
        ) : (
          <span title={`${t('title')} · ${caption}`} className="inline-flex"><ConsentChip contact={contact} className={chip} /></span>
        )}
        {confirmBox}
      </section>
    );
  }

  // One status row: icon tile, title and since-when, and the state on the right. The state
  // is also the menu for changing it; recording an opt-in still asks for confirmation below.
  return (
    <section aria-labelledby="consent-title" data-consent-section={view.status}>
      <div className="flex min-w-0 items-center gap-3">
        <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', TILE[view.status])}>
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 id="consent-title" ref={headingRef} tabIndex={-1} className="text-[13px] leading-5 font-semibold outline-none" title={t(`hint.${view.status}`)}>
            {t('title')}
          </h3>
          <p className="text-muted-foreground line-clamp-2 text-[12px] leading-4" title={caption}>{caption}</p>
        </div>
        {canEdit && !confirming ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              ref={optInRef}
              disabled={busy}
              aria-label={t('title')}
              className="inline-flex shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
            >
              <ConsentChip contact={contact} className="pr-1.5" />
              <span className="sr-only">{t(LABEL[view.status])}</span>
            </DropdownMenuTrigger>
            {menuItems}
          </DropdownMenu>
        ) : (
          <ConsentChip contact={contact} />
        )}
      </div>
      {confirmBox}
    </section>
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
