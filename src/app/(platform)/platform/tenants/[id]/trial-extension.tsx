'use client';

// Workspace overview: one-click trial extension (+7 / +14 days, reason required) for a trial that Bodhinox runs
// (not one billed by the payment provider). POST /api/platform/tenants/:id/trial sends the trial end shown here, so a
// repeated click is refused (stale_version) instead of extending twice. Validated and audited like any manual
// subscription change.

import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { SegmentedControl } from '@/components/ui/segmented-control';
import type { PlatformTenantDetail } from '@/types/platform';
import { platformApi, useErrorText } from '../../../_components/platform-api';
import { ConsoleSection, StatusMessage } from '../../../_components/console-ui';

const ERRORS = ['invalid', 'reason_required', 'invalid_duration', 'trial_not_extendable', 'stale_version', 'unknown_account'] as const;
const REASON_MIN = 10;
const DAY = 86_400_000;

/** Whether the workspace has a trial Bodhinox can extend here. */
export const canExtendTrial = (tenant: PlatformTenantDetail): boolean =>
  tenant.subscription?.status === 'trialing' && !tenant.subscription.has_provider_subscription && !!tenant.subscription.trial_ends_at;

export function TrialExtension({ tenant, onSaved }: { tenant: PlatformTenantDetail; onSaved: (message: string) => Promise<void> }) {
  const t = useTranslations('Platform.trialExtension');
  const tt = useTranslations('Platform.tenant');
  const format = useFormatter();
  const errorText = useErrorText();
  const [days, setDays] = useState<'7' | '14'>('7');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endsAt = tenant.subscription?.trial_ends_at;
  if (!endsAt) return null;
  const date = (d: Date) => format.dateTime(d, { dateStyle: 'medium' });
  const newEnd = new Date(Math.max(new Date(endsAt).getTime(), Date.now()) + Number(days) * DAY);
  const missing = REASON_MIN - reason.trim().length;

  async function extend(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const answer = await platformApi<{ after: { trial_ends_at: string | null } | null }>(`/api/platform/tenants/${tenant.account_id}/trial`, {
        body: { days: Number(days), reason: reason.trim(), trialEndsAt: new Date(endsAt!).toISOString() },
      });
      setReason('');
      const after = answer.after?.trial_ends_at;
      await onSaved(t('saved', { date: date(after ? new Date(after) : newEnd) }));
    } catch (e) {
      setError(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConsoleSection title={t('title')} description={t('ends', { date: date(new Date(endsAt)) })} testId="trial-extension">
      <form onSubmit={extend} className="flex flex-col gap-4">
        <p className="text-footnote text-muted-foreground">{t('help')}</p>
        <SegmentedControl<'7' | '14'> aria-label={t('daysLabel')} value={days} onValueChange={setDays}
          options={[{ value: '7', label: t('plus7') }, { value: '14', label: t('plus14') }]} />
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="trial-reason">{t('reason')}</Label>
          <Textarea id="trial-reason" required minLength={REASON_MIN} maxLength={500} value={reason} aria-describedby="trial-reason-hint"
            onChange={(e) => setReason(e.target.value)} />
          {missing > 0 && <p id="trial-reason-hint" className="text-footnote text-muted-foreground">{tt('reasonMore', { count: missing })}</p>}
        </div>
        {error && <StatusMessage tone="error">{error}</StatusMessage>}
        <div className="border-border flex flex-wrap items-center gap-3 border-t pt-4">
          <Button type="submit" disabled={busy || missing > 0}>{t('confirm', { days: Number(days) })}</Button>
          <span className="text-footnote text-muted-foreground" data-testid="trial-new-end">{t('newEnd', { date: date(newEnd) })}</span>
        </div>
      </form>
    </ConsoleSection>
  );
}
