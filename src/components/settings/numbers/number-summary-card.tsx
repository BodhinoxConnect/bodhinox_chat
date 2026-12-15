'use client';

// Settings → WhatsApp: the shown number at a glance, ManyChat's account card. Two rows of label-over-value
// cells split by hairlines: name, Phone Number ID, messaging limit and number status, then the WABA id,
// quality, display-name review and registration. The ids copy on click; "Verify with Meta" re-runs the
// registration check. Read-only apart from that: rename, default and disconnect stay in the numbers list.

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Copy, Loader2, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { numberLabel, type WhatsAppNumberDto } from './use-whatsapp-numbers';
import { QUALITY_CLASSES, qualityKey, tierText } from './numbers-list';

const PILL = 'inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-xs font-medium';
const GOOD = 'border-emerald-500/20 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400';
const BAD = 'border-red-500/20 bg-red-500/10 text-red-700 dark:text-red-400';
const WAIT = 'border-amber-500/20 bg-amber-500/10 text-amber-800 dark:text-amber-400';

function Cell({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn('min-w-0 space-y-1 px-4 py-3 sm:border-l sm:border-separator sm:first:border-l-0', className)}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="min-w-0 text-sm text-foreground">{children}</div>
    </div>
  );
}

function CopyValue({ value, label }: { value: string; label: string }) {
  const t = useTranslations('whatsappNumbers.summary');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label={t('copy', { label })}
      className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md text-left font-medium text-[color-mix(in_srgb,var(--primary)_80%,black)] hover:underline focus-visible:outline-2 focus-visible:outline-primary sm:min-h-0 dark:text-primary"
    >
      <span className="truncate tabular-nums">{value}</span>
      <Copy className="size-3.5 shrink-0" aria-hidden />
    </button>
  );
}

export function NumberSummaryCard({
  number,
  registered,
  verifying,
  onVerify,
}: {
  number: WhatsAppNumberDto;
  registered: boolean;
  verifying: boolean;
  onVerify: () => void;
}) {
  const t = useTranslations('whatsappNumbers.summary');
  const tn = useTranslations('whatsappNumbers');
  const name = numberLabel(number, tn);
  const quality = qualityKey(number.quality_rating);
  // The number's own status, as the list shows it; the page's health check speaks in its own line below.
  const live = number.status === 'connected' && !number.removed;
  const nameStatus = number.name_status?.toUpperCase() ?? null;

  return (
    <section aria-label={t('title', { name })} className="relative overflow-hidden rounded-group border border-separator bg-grouped-surface">
      <div className="absolute top-2 right-2">
        <Button type="button" variant="ghost" size="sm" className="min-h-11 text-muted-foreground sm:min-h-8" onClick={onVerify} disabled={verifying}>
          {verifying ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />}
          {t('verify')}
        </Button>
      </div>
      <div className="grid pt-10 sm:grid-cols-2 lg:grid-cols-4 lg:pt-0 lg:pr-36">
        <div className="flex min-w-0 items-center gap-3 px-4 py-3 pr-28 sm:pr-4">
          <span aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-full bg-amber-400 text-lg font-semibold text-white">
            {name.trim().charAt(0).toUpperCase() || '#'}
          </span>
          <span className="min-w-0">
            <span className="block text-xs text-muted-foreground">{t('displayName')}</span>
            <span className="block truncate text-base font-semibold">{name}</span>
          </span>
        </div>
        <Cell label={t('phoneNumberId')}><CopyValue value={number.phone_number_id} label={t('phoneNumberId')} /></Cell>
        <Cell label={t('limit')}>{tierText(number.messaging_limit_tier, tn)}</Cell>
        <Cell label={t('status')}>
          <span className={cn(PILL, live ? GOOD : BAD)}>
            {live ? tn('settings.statusConnected') : tn('settings.statusDisconnected')}
          </span>
        </Cell>
      </div>
      <div className="mx-4 border-t border-separator" />
      <div className="grid sm:grid-cols-2 lg:grid-cols-4">
        <Cell label={t('wabaId')}>{number.waba_id ? <CopyValue value={number.waba_id} label={t('wabaId')} /> : '—'}</Cell>
        <Cell label={t('quality')}>
          <span className={cn(PILL, QUALITY_CLASSES[quality])}>{tn(`settings.ratings.${quality}`)}</span>
        </Cell>
        <Cell label={t('nameStatus')}>
          {nameStatus ? (
            <span className={cn(PILL, nameStatus === 'APPROVED' ? GOOD : nameStatus.includes('DECLINED') || nameStatus.includes('REJECTED') ? BAD : WAIT)}>
              {nameStatus === 'APPROVED' ? t('approved') : nameStatus.includes('DECLINED') || nameStatus.includes('REJECTED') ? t('declined') : t('inReview')}
            </span>
          ) : '—'}
        </Cell>
        <Cell label={t('registration')}>
          <span className={cn(PILL, registered ? GOOD : WAIT)}>{registered ? t('registered') : t('notRegistered')}</span>
        </Cell>
      </div>
    </section>
  );
}
