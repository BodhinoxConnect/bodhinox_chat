'use client';

// Settings: the integration Health card. One row per connected integration
// from GET /api/integrations/health (stored status columns only, no provider
// call on load): state, last success, last error code and where to fix it.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { RefreshCw } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup } from '../settings-row';
import type { HealthState, IntegrationHealthRow } from '@/lib/platform/health';

const STATE_VARIANT: Record<HealthState, 'secondary' | 'destructive' | 'outline'> = {
  ok: 'secondary',
  attention: 'destructive',
  disconnected: 'outline',
};

/** Stored codes that all mean the sign-in no longer works. */
const EXPIRED = new Set(['token', 'auth', 'api_unauthorized', 'invalid_grant', 'refresh_rejected']);

/** The stored state of every connection, for the list of apps and the details below it. */
export function useIntegrationHealth() {
  const [rows, setRows] = useState<IntegrationHealthRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const response = await authFetch('/api/integrations/health');
      if (!response.ok) throw new Error('load failed');
      setRows((await response.json()).integrations as IntegrationHealthRow[]);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return { rows, failed, loading, load };
}

export function IntegrationHealthCard({ rows, failed, loading, load, hrefFor }: ReturnType<typeof useIntegrationHealth> & {
  /** Where a connection is put right. */
  hrefFor: (row: IntegrationHealthRow) => string;
}): React.ReactElement {
  const t = useTranslations('Settings.integrationHealth');
  const format = useFormatter();
  // Meta's own numbers stay; our codes are shown in words.
  const errorWords = (code: string) => {
    if (/^[\d:]+$/.test(code)) return code;
    const key = `errors.${EXPIRED.has(code) ? 'expired' : code}`;
    return t.has(key) ? t(key) : t('errors.other');
  };
  const when = (value: string | null) => (value ? format.relativeTime(new Date(value), new Date()) : t('never'));
  return (
    <SettingsGroup
      footer={t('description')}
      action={
        <Button type="button" variant="ghost" size="icon" onClick={() => void load()} disabled={loading} aria-label={t('refresh')}>
          <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} aria-hidden />
        </Button>
      }
    >
        {rows === null && !failed && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
        {failed && (
          <SettingsBlock><InlineError message={t('loadFailed')} onRetry={() => void load()} /></SettingsBlock>
        )}
        {rows !== null && rows.length === 0 && <SettingsBlock><p className="text-muted-foreground text-sm">{t('empty')}</p></SettingsBlock>}
        {rows !== null && rows.length > 0 && (
          <ul>
            {rows.map((row) => (
              <li key={`${row.kind}:${row.id}`} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5`}>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {t(`kinds.${row.kind}`)}
                    {row.label && <span className="text-muted-foreground ml-2 font-normal">{row.label}</span>}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {t('lastSuccess', { when: when(row.lastSuccessAt) })}
                    {row.lastErrorCode && <> · {t('lastError', { code: errorWords(row.lastErrorCode) })}</>}
                    {row.tokenExpiresAt && <> · {t('tokenExpires', { when: when(row.tokenExpiresAt) })}</>}
                  </p>
                </div>
                <Badge variant={STATE_VARIANT[row.state]}>{t(`states.${row.state}`)}</Badge>
                {row.state !== 'ok' && (
                  <Link href={hrefFor(row)} className={buttonVariants({ variant: 'link', size: 'sm', className: 'px-0' })}>
                    {t('fix')}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
    </SettingsGroup>
  );
}
