'use client';

// Settings → WhatsApp: the shown number at a glance, ManyChat's account card. Two rows of label-over-value
// cells split by hairlines: name, Phone Number ID and messaging limit, then the WABA id, quality,
// display-name review and registration (the number's status is in the list row above). The ids copy on
// click; "Verify with Meta" in the Registration cell re-runs the registration check, and an unregistered
// number's reason sits under its pill with Meta's details folded away. Read-only apart from that:
// rename, default and disconnect stay in the numbers list.

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Copy, Loader2, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { numberLabel, type WhatsAppNumberDto } from './use-whatsapp-numbers';
import { accountStatusKey, QUALITY_CLASSES, qualityKey, tierText } from './numbers-list';

// The card's parts are shared with Settings → Instagram (instagram-summary-card.tsx).
export const PILL = 'inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-xs font-medium';
export const GOOD = 'border-emerald-500/20 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400';
export const BAD = 'border-red-500/20 bg-red-500/10 text-red-700 dark:text-red-400';
export const WAIT = 'border-amber-500/20 bg-amber-500/10 text-amber-800 dark:text-amber-400';

export function Cell({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn('min-w-0 space-y-1 px-4 py-3 sm:border-l sm:border-separator sm:first:border-l-0', className)}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="min-w-0 text-sm text-foreground">{children}</div>
    </div>
  );
}

export function CopyValue({ value, label }: { value: string; label: string }) {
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
      title={value}
      // A quiet grey value on one line, like a System Settings info row; it darkens on hover and copies the whole value.
      className="group/copy inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md text-left text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary sm:min-h-6"
    >
      <span className="min-w-0 truncate tabular-nums">{value}</span>
      <Copy className="size-3.5 shrink-0 opacity-70 group-hover/copy:opacity-100" aria-hidden />
    </button>
  );
}

export function SummaryCard({ label, testId, children }: { label: string; testId?: string; children: ReactNode }) {
  return (
    <section aria-label={label} data-testid={testId} className="@container overflow-hidden rounded-group border border-separator bg-grouped-surface">
      {children}
    </section>
  );
}

export function SummaryRow({ children }: { children: ReactNode }) {
  return <div className="grid @md:grid-cols-2 @3xl:grid-cols-4">{children}</div>;
}

/** The name takes two columns, so it and the ids show in full. */
export function SummaryName({ label, name, initial }: { label: string; name: string; initial: string }) {
  return (
    <div className="flex min-w-0 items-center gap-3 px-4 py-3 @md:col-span-2">
      <span aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-full bg-amber-400 text-lg font-semibold text-white">
        {initial}
      </span>
      <span className="min-w-0">
        <span className="block text-xs text-muted-foreground">{label}</span>
        <span className="block text-base font-semibold break-words">{name}</span>
      </span>
    </div>
  );
}

export function NumberSummaryCard({
  number,
  registered,
  verifying,
  onVerify,
  registrationNote,
  registrationDetails,
}: {
  number: WhatsAppNumberDto;
  registered: boolean;
  verifying: boolean;
  onVerify: () => void;
  /** Why the number is not registered: one short line under the Registration pill. */
  registrationNote?: ReactNode;
  /** Meta's own words and the last check's results, folded under Details at the bottom of the card. */
  registrationDetails?: ReactNode;
}) {
  const t = useTranslations('whatsappNumbers.summary');
  const tn = useTranslations('whatsappNumbers');
  const name = numberLabel(number, tn);
  const quality = qualityKey(number.quality_rating);
  const nameStatus = number.name_status?.toUpperCase() ?? null;

  const approved = nameStatus === 'APPROVED';
  const declined = !!nameStatus && (nameStatus.includes('DECLINED') || nameStatus.includes('REJECTED'));
  // Only what needs attention shows up front: an unapproved display name and an unregistered number.
  const showNameStatus = !!nameStatus && !approved;
  const showProblems = showNameStatus || !registered;
  const hasIds = !!number.phone_number_id || !!number.waba_id;

  return (
    <SummaryCard label={t('title', { name })}>
      {/* Name takes two columns; limit and quality fill the rest, so 4-up, 2-up and 1-up all pack without holes. */}
      <SummaryRow>
        <SummaryName label={t('displayName')} name={name} initial={name.trim().charAt(0).toUpperCase() || '#'} />
        <Cell label={t('limit')} className="sm:border-l-0 @3xl:border-l">{tierText(number.messaging_limit_tier, tn)}</Cell>
        <Cell label={t('quality')}>
          <span className={cn(PILL, QUALITY_CLASSES[quality])}>{tn(`settings.ratings.${quality}`)}</span>
        </Cell>
      </SummaryRow>
      {showProblems && (
        <>
          <div className="mx-4 border-t border-separator" />
          <SummaryRow>
            {showNameStatus && (
              <Cell label={t('nameStatus')}>
                <span className={cn(PILL, declined ? BAD : WAIT)}>{declined ? t('declined') : t('inReview')}</span>
              </Cell>
            )}
            {!registered && (
              <Cell label={t('registration')}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn(PILL, WAIT)}>{t('notRegistered')}</span>
                  <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={onVerify} disabled={verifying}>
                    {verifying ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />}
                    {t('verify')}
                  </Button>
                </div>
                {registrationNote && <p className="mt-1 text-xs text-muted-foreground">{registrationNote}</p>}
              </Cell>
            )}
          </SummaryRow>
        </>
      )}
      {/* WhatsApp account status from the health sync; shown once known. */}
      {(number.payment_method_status || number.business_verification_status || number.account_review_status) && (
        <>
          <div className="mx-4 border-t border-separator" />
          <SummaryRow>
            {number.payment_method_status && (
              <Cell label={tn('settings.payment')}>
                <span data-testid="whatsapp-number-payment" className={cn(PILL, number.payment_method_status === 'added' ? GOOD : BAD)}>
                  {tn(`settings.paymentStatus.${number.payment_method_status === 'added' ? 'added' : 'missing'}`)}
                </span>
              </Cell>
            )}
            {number.business_verification_status && (
              <Cell label={tn('settings.businessVerification')}>{tn(`settings.accountStatus.${accountStatusKey(number.business_verification_status)}`)}</Cell>
            )}
            {number.account_review_status && (
              <Cell label={tn('settings.accountReview')}>{tn(`settings.accountStatus.${accountStatusKey(number.account_review_status)}`)}</Cell>
            )}
          </SummaryRow>
        </>
      )}
      {(hasIds || registrationDetails) && (
        <details className="mx-4 border-t border-separator py-3 text-sm">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">{t('details')}</summary>
          <div className="mt-2 space-y-2">
            {number.phone_number_id && (
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{t('phoneNumberId')}</p>
                <CopyValue value={number.phone_number_id} label={t('phoneNumberId')} />
              </div>
            )}
            {number.waba_id && (
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{t('wabaId')}</p>
                <CopyValue value={number.waba_id} label={t('wabaId')} />
              </div>
            )}
            {registrationDetails && <div>{registrationDetails}</div>}
          </div>
        </details>
      )}
    </SummaryCard>
  );
}
