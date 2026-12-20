'use client';

import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import { ChevronDown, Laptop, Smartphone, Tablet, MonitorSmartphone } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { countryName } from '@/lib/geo/country';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsIcon } from './settings-row';
import { SignOutAllRow } from './sessions-card';

type DeviceSession = {
  id: string;
  current: boolean;
  browser: string | null;
  os: string | null;
  device: 'desktop' | 'mobile' | 'tablet' | 'unknown';
  createdAt: string;
  lastUsedAt: string;
  ip?: string | null;
  country?: string | null;
};
/** A long list starts with this many, the current device first. */
const FIRST = 5;
const ICONS = { desktop: Laptop, mobile: Smartphone, tablet: Tablet, unknown: MonitorSmartphone };

/** Active sessions for the signed-in user, with per-device, "all other devices" and "all devices" sign-out. */
export function DeviceSessionsCard() {
  const t = useTranslations('Settings.security.devices');
  const confirm = useConfirm();
  const format = useFormatter();
  const locale = useLocale();
  const [sessions, setSessions] = useState<DeviceSession[] | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const response = await authFetch('/api/auth/sessions');
    if (!response.ok) throw new Error('load failed');
    const list: DeviceSession[] = (await response.json()).sessions;
    setSessions(list.sort((a, b) => Number(b.current) - Number(a.current)));
  }, []);
  useEffect(() => {
    load().catch(() => setMessage(t('loadFailed')));
  }, [load, t]);

  async function revoke(query: string, key: string) {
    setBusy(key);
    setMessage(null);
    try {
      const response = await authFetch(`/api/auth/sessions?${query}`, { method: 'DELETE' });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        setMessage(result?.error?.message ?? t('revokeFailed'));
      }
      await load();
    } catch {
      setMessage(t('revokeFailed'));
    } finally {
      setBusy(null);
    }
  }

  const others = sessions?.filter((session) => !session.current).length ?? 0;
  return (
    <SettingsGroup icon={MonitorSmartphone} title={t('title')} footer={t('description')}>
      {sessions === null && !message && (
        <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-3 px-4 py-3 @2xl:px-6')} aria-busy="true" aria-label={t('loading')}>
          <div className="size-5 animate-pulse rounded bg-muted" />
          <div className="flex-1 space-y-1.5">
            <div className="h-3.5 w-1/2 animate-pulse rounded bg-muted" />
            <div className="h-3 w-2/3 animate-pulse rounded bg-muted" />
          </div>
        </div>
      )}
      {(showAll ? sessions : sessions?.slice(0, FIRST))?.map((session, index) => {
        const Icon = ICONS[session.device] ?? MonitorSmartphone;
        const name = [session.browser ?? t('unknownBrowser'), session.os ?? t('unknownOs')].join(' · ');
        // Where it was signed in from (v1.4-p); the server sends neither while its switch is off.
        const place = [session.ip && t('ip', { ip: session.ip }), session.country && countryName(locale, session.country)].filter(Boolean).join(' · ');
        return (
          <div key={session.id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-3.5 px-4 py-3 @2xl:px-6')}>
            <SettingsIcon icon={Icon} tone="neutral" />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
                <span className="min-w-0 truncate">{name}</span>
                {session.current && <span className="rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">{t('thisDevice')}</span>}
              </p>
              <p className="text-muted-foreground text-xs">
                {t('activity', {
                  lastUsed: format.relativeTime(new Date(session.lastUsedAt), new Date()),
                  signedIn: format.dateTime(new Date(session.createdAt), { dateStyle: 'medium' }),
                })}
              </p>
              {place && <p className="text-muted-foreground text-xs">{place}</p>}
            </div>
            {!session.current && (
              <Button
                type="button"
                // "Show all" goes away when pressed; the keyboard moves on to the first row it revealed.
                autoFocus={showAll && index === FIRST}
                variant="ghost"
                size="sm"
                className="min-h-11 text-destructive sm:min-h-8"
                disabled={busy !== null}
                onClick={() => revoke(`id=${encodeURIComponent(session.id)}`, session.id)}
              >
                {t('signOut')}
              </Button>
            )}
          </div>
        );
      })}
      {!showAll && sessions && sessions.length > FIRST && (
        <GroupedListRow
          className="@2xl:px-6"
          title={t('showAll', { count: sessions.length })}
          trailing={<ChevronDown aria-hidden className="size-4" />}
          onClick={() => setShowAll(true)}
        />
      )}
      {message && (
        <SettingsBlock className="py-3">
          <p role="status" className="text-sm">
            {message}
          </p>
        </SettingsBlock>
      )}
      {others > 0 && (
        <GroupedListRow
          className="@2xl:px-6"
          destructive
          title={t('signOutOthers', { count: others })}
          onClick={busy !== null ? undefined : async () => {
            // Many browsers at once: ask first (the single Sign out beside a session acts at once).
            const ok = await confirm({ title: t('confirmOthers', { count: others }), body: t('confirmOthersBody'), confirmLabel: t('signOutOthers', { count: others }), destructive: true });
            if (ok) void revoke('scope=others', 'others');
          }}
        />
      )}
      <SignOutAllRow />
    </SettingsGroup>
  );
}
