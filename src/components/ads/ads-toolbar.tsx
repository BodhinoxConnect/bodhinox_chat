'use client';

// The Ads page's shared controls: which ad account (when more than one is
// linked) and which date range, as two menus. A tab shows only the ones it
// reads (Ads and Results: both; Campaigns: the account).

import { useTranslations } from 'next-intl';
import { OptionSelect } from '@/components/ui/option-select';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';
import { customRange, presetRange, type AdsRange, type RangePreset } from './ads-shared';
import { DatePicker } from '@/components/ui/date-picker';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { toZonedInput } from '@/lib/time/workspace-time';

const PRESETS: Exclude<RangePreset, 'custom'>[] = ['last_7d', 'last_30d', 'last_90d'];

export function AdsToolbar({ accounts, adAccountId, onAccount, range, onRange, dates = true }: {
  accounts: LinkedAdAccount[];
  /** null = all linked ad accounts. */
  adAccountId: string | null;
  onAccount: (id: string | null) => void;
  range: AdsRange;
  onRange: (range: AdsRange) => void;
  /** Off on a tab that does not read the date range. */
  dates?: boolean;
}) {
  const t = useTranslations('Ads.toolbar');
  const { timeZone } = useWorkspaceTime();
  if (accounts.length <= 1 && !dates) return null;
  return (
    <div data-support-area="ads.toolbar" className="flex max-w-full flex-wrap items-center gap-2" data-testid="ads-toolbar">
      {accounts.length > 1 && (
        <OptionSelect
          fit
          aria-label={t('account')}
          className="max-w-[16rem]"
          value={adAccountId ?? 'all'}
          onValueChange={(v) => onAccount(v === 'all' ? null : v)}
          options={[
            { value: 'all', label: t('allAccounts') },
            ...accounts.map((a) => ({ value: a.adAccountId, label: `${a.name ?? a.adAccountId}${a.currency ? ` · ${a.currency}` : ''}` })),
          ]}
        />
      )}
      {dates && (
        <OptionSelect
          fit
          aria-label={t('range')}
          value={range.preset}
          onValueChange={(v) => { const preset = v as RangePreset; onRange(preset === 'custom' ? customRange(range.from, range.to) : presetRange(preset)); }}
          options={[...PRESETS, 'custom' as const].map((preset) => ({ value: preset, label: t(`presets.${preset}`) }))}
        />
      )}
      {dates && range.preset === 'custom' && (
        <div className="flex items-center gap-2">
          <DatePicker label={t('from')} value={range.from} onChange={(v) => v && onRange(customRange(v, range.to))} max={range.to} className="w-40" />
          <span className="text-muted-foreground" aria-hidden>–</span>
          <DatePicker label={t('to')} value={range.to} onChange={(v) => v && onRange(customRange(range.from, v))} min={range.from} max={toZonedInput(new Date(), timeZone).slice(0, 10)} className="w-40" />
        </div>
      )}
    </div>
  );
}
