'use client';

// Money on the console's AI pages: amounts are stored in integer micro-USD (1 = $0.000001). Shown in US
// dollars with cents, and with up to 4 decimals below one cent so small model costs do not read as $0.00.
// Also the CSV download button the AI usage tables share.

import { useState } from 'react';
import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { PlatformApiError, platformDownload, useErrorText } from './platform-api';
import { StatusMessage } from './console-ui';

/** Dollars for an amount in micro-USD. */
export function useUsd() {
  const format = useFormatter();
  return (micro: number | null | undefined): string => {
    if (micro === null || micro === undefined) return '-';
    const dollars = micro / 1_000_000;
    const small = micro !== 0 && Math.abs(micro) < 10_000;
    return format.number(dollars, { style: 'currency', currency: 'USD', minimumFractionDigits: small ? 4 : 2, maximumFractionDigits: small ? 6 : 2 });
  };
}

/** A price in micro-USD per million tokens as typed dollars ("0.15"), for an edit field. */
export const microToDollarText = (micro: number): string => {
  const whole = Math.floor(micro / 1_000_000);
  const frac = String(micro % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
};

/** "Download CSV" for one table of the AI usage page (POST /api/platform/ai/usage/export; audited, rate limited). */
export function UsageCsvButton({ group, from, to }: { group: string; from: string; to: string }) {
  const t = useTranslations('Platform.aiUsage');
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function download() {
    setBusy(true);
    setError(null);
    try {
      const file = await platformDownload('/api/platform/ai/usage/export', { from, to, group });
      const url = URL.createObjectURL(file.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `bodhinox-ai-${group.replace('_', '-')}-${from}-${to}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(e instanceof PlatformApiError && e.code === 'rate_limited' ? t('csvRateLimited') : errorText(e, [], () => t('csvFailed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <Button type="button" variant="secondary" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => void download()}
        data-testid={`ai-usage-csv-${group}`}>
        <Download className="size-4" aria-hidden />
        {busy ? t('csvBusy') : t('csv')}
      </Button>
      {error && <StatusMessage tone="error">{error}</StatusMessage>}
    </div>
  );
}
