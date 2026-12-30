'use client';

/**
 * The workspace time zone in the browser. WorkspaceTimeZoneProvider (inside the dashboard's
 * AuthProvider) reads it once per workspace from GET /api/inbox/settings (every member with a plain
 * role may; a custom role has the zone in its my-access answer, without this request) and sets it as next-intl's time zone, so every useFormatter().dateTime without its own timeZone
 * renders in workspace time, not the browser's. useWorkspaceTime() gives the zone and formatters
 * for code that formats dates itself. India time until loaded, outside the provider, or when the
 * read fails. Settings > Workspace calls setTimeZone after a save so the app follows at once.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { NextIntlClientProvider, useLocale, useMessages } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { formatDate, type DateStyle } from '@/lib/format/date';
import { activeRegion, enableRegionFormats } from '@/lib/format/region';
import { DEFAULT_TIME_ZONE, resolveTimeZone, timeZoneShortLabel } from '@/lib/time/workspace-time';

interface WorkspaceTimeZoneValue {
  timeZone: string;
  locale: string;
  loaded: boolean;
  setTimeZone: (zone: string) => void;
}

const WorkspaceTimeZoneContext = createContext<WorkspaceTimeZoneValue | null>(null);

export function WorkspaceTimeZoneProvider({ children }: { children: ReactNode }) {
  const { accountId, loading: signingIn, access } = useAuth();
  const accessZone = access?.timeZone;
  const locale = useLocale();
  const messages = useMessages();
  const [state, setState] = useState<{ accountId: string | null; zone: string | null; loaded: boolean }>(
    { accountId: null, zone: null, loaded: false },
  );

  // The chosen region format applies inside the dashboard only. The shell shows its loading state first, so every
  // page is drawn after this ran.
  useEffect(() => enableRegionFormats(), []);

  useEffect(() => {
    // A custom role's levels are here once signing in ends; before that nobody knows who has to ask.
    if (!accountId || signingIn || accessZone) return;
    let live = true;
    authFetch('/api/inbox/settings', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { settings?: { timezone?: unknown } } | null) => {
        if (live) setState({ accountId, zone: body && resolveTimeZone(body.settings?.timezone), loaded: true });
      })
      .catch(() => { if (live) setState({ accountId, zone: null, loaded: true }); });
    return () => { live = false; };
  }, [accountId, signingIn, accessZone]);

  // A switched workspace never shows the previous one's zone while its own loads.
  const current = state.accountId === accountId;
  const timeZone = (current && state.zone) || (accessZone ? resolveTimeZone(accessZone) : DEFAULT_TIME_ZONE);
  const loaded = (current && state.loaded) || !!accessZone;
  const setTimeZone = useCallback((zone: string) => setState({ accountId, zone: resolveTimeZone(zone), loaded: true }), [accountId]);
  const value = useMemo(() => ({ timeZone, locale, loaded, setTimeZone }), [timeZone, locale, loaded, setTimeZone]);

  return (
    <WorkspaceTimeZoneContext.Provider value={value}>
      <NextIntlClientProvider locale={locale} messages={messages} timeZone={timeZone}>
        {children}
      </NextIntlClientProvider>
    </WorkspaceTimeZoneContext.Provider>
  );
}

/** The workspace zone and formatters bound to it and the current locale (English outside the provider). */
export function useWorkspaceTime() {
  const ctx = useContext(WorkspaceTimeZoneContext);
  const locale = ctx?.locale ?? 'en';
  const timeZone = ctx?.timeZone ?? DEFAULT_TIME_ZONE;
  const format = useCallback(
    (value: Date | string | number | null | undefined, style: DateStyle = 'datetime') => formatDate(value, { style, locale, timeZone }),
    [locale, timeZone],
  );
  const formatWith = useCallback(
    (value: Date | string | number | null | undefined, options: Intl.DateTimeFormatOptions) => {
      if (value === null || value === undefined || value === '') return '';
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      try {
        return new Intl.DateTimeFormat(activeRegion() ?? locale, { ...options, timeZone }).format(date);
      } catch {
        return new Intl.DateTimeFormat('en-IN', { ...options, timeZone }).format(date);
      }
    },
    [locale, timeZone],
  );
  return {
    timeZone,
    loaded: ctx?.loaded ?? false,
    setTimeZone: ctx?.setTimeZone ?? (() => {}),
    /** formatDate (src/lib/format/date.ts) in the workspace zone: 'date' | 'time' | 'datetime' | 'day' | 'relative'. */
    formatDate: format,
    /** Intl.DateTimeFormat with your own options, in the workspace zone. */
    formatWith,
    /** A short zone name for beside a field, e.g. "IST". */
    zoneShort: timeZoneShortLabel(timeZone, locale),
  };
}
