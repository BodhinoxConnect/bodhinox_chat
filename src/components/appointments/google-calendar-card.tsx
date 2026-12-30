'use client';

/**
 * Appointments > Team: the member's OWN Google Calendar (v2.2-g). Connect, connected (the Google account's email, Disconnect)
 * or needs attention. Shows nothing at all while GOOGLE_CALENDAR_ENABLED is off, unless a connection stored earlier can still
 * be removed; while it was never set up, nothing is even asked. A viewer sees only a connection they made earlier, to remove
 * it. Each member sees and changes only their own; no token or busy time ever reaches the browser.
 */

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { CalendarSync, Loader2, Unplug } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { SettingsBlock, SettingsGroup } from '@/components/settings/settings-row';
import { authFetch } from '@/lib/auth/client';
import type { GoogleCalendarCardMode } from '@/lib/integrations/google-calendar/config';
import type { CalendarConnectionDto } from '@/lib/integrations/google-calendar/connection';

/** ?google_calendar=<outcome> values the callback can send, and refusal codes of the routes. */
export const CALENDAR_OUTCOMES = [
  'denied', 'signed_out', 'forbidden', 'save_failed', 'not_enabled', 'invalid_state', 'auth', 'missing_scopes',
  'no_refresh_token', 'no_email', 'provider_unreachable',
] as const;

const isOutcome = (code: unknown): code is (typeof CALENDAR_OUTCOMES)[number] => (CALENDAR_OUTCOMES as readonly unknown[]).includes(code);

/** Whether the card has anything to show: the feature is on, or a stored connection can still be removed. */
export const calendarCardVisible = (state: CalendarConnectionDto | null, canConnect = true): boolean =>
  !!state && ((canConnect && state.available) || state.status !== null);

export function CalendarCardView({ state, canConnect = true, loadFailed = false, busy = false, onConnect, onDisconnect, onRetry }: {
  state: CalendarConnectionDto | null; canConnect?: boolean;
  /** Said only where the feature is known to be on. */
  loadFailed?: boolean; busy?: boolean;
  onConnect: () => void; onDisconnect: () => void; onRetry: () => void;
}) {
  const t = useTranslations('Integrations.googleCalendar');
  if (!loadFailed && !calendarCardVisible(state, canConnect)) return null;
  const needsAttention = state?.status === 'error';
  const notes = !state || !canConnect ? [] : !state.available ? [t('unavailable')] : [
    ...(needsAttention ? [t('attention')] : []),
    ...(state.connected && !state.is_practitioner ? [t('notLinked')] : []),
    ...(state.connected && state.last_read_error_at ? [t('readFailed')] : []),
    ...(state.connected && state.meet_permission_missing ? [t('meetPermission')] : []),
  ];
  return (
    <section id="appt-section-my-calendar" className="scroll-mt-20 space-y-3">
      <SettingsGroup
        title={<><CalendarSync className="size-4" aria-hidden="true" /> {t('title')}
          {state?.connected && <Badge variant="secondary">{t('statusConnected')}</Badge>}
          {needsAttention && <Badge variant="outline">{t('statusAttention')}</Badge>}</>}
        footer={t('description')}
        action={canConnect && state?.available && (!state.connected || state.meet_permission_missing) ? (
          <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={onConnect} disabled={busy}>
            {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
            {needsAttention || state.meet_permission_missing ? t('reconnect') : t('connect')}
          </Button>
        ) : undefined}
        more={[{ label: t('disconnect'), icon: Unplug, destructive: true, disabled: busy, hidden: !state?.status, onSelect: onDisconnect }]}
      >
        {loadFailed && !state
          ? <SettingsBlock><InlineError message={t('loadFailed')} onRetry={onRetry} /></SettingsBlock>
          : <GroupedListRow
              title={state?.google_email ? t('connectedAs', { email: state.google_email }) : t('connect')}
              subtitle={notes.length ? notes.join(' ') : undefined}
              className="[&_.truncate]:whitespace-normal"
            />}
      </SettingsGroup>
    </section>
  );
}

export function GoogleCalendarCard({ canEdit, mode, refreshKey }: {
  canEdit: boolean; mode: GoogleCalendarCardMode;
  /** Changes when the practitioners do: one may have been linked to this member. */
  refreshKey: number;
}) {
  const t = useTranslations('Integrations.googleCalendar');
  const confirm = useConfirm();
  const outcome = useSearchParams().get('google_calendar');
  const [state, setState] = useState<CalendarConnectionDto | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const errorText = useCallback((code: unknown) => t(`errors.${isOutcome(code) ? code : 'generic'}`), [t]);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const res = await authFetch('/api/integrations/google-calendar', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setState(await res.json());
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => { if (mode !== 'off') void load(); }, [mode, load, refreshKey]);

  useEffect(() => {
    if (!outcome) return;
    if (outcome === 'connected') toast.success(t('connected'));
    else if (isOutcome(outcome)) toast.error(t(`errors.${outcome}`));
    // Said once: a reload or a shared link must not say it again.
    const url = new URL(window.location.href);
    url.searchParams.delete('google_calendar');
    window.history.replaceState(null, '', url);
  }, [outcome, t]);

  const send = async (path: string, method: 'POST' | 'DELETE') => {
    const res = await authFetch(`/api/integrations/google-calendar${path}`, { method });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errorText(json.code));
    return json;
  };
  const failed = (error: unknown) => toast.error(error instanceof Error && error.message ? error.message : t('errors.generic'));

  const connect = async () => {
    setBusy(true);
    try {
      const { url } = await send('/connect', 'POST');
      if (typeof url !== 'string') throw new Error(errorText(null));
      window.location.assign(url);
    } catch (error) {
      failed(error);
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!(await confirm({ title: t('disconnectConfirm'), confirmLabel: t('disconnect'), destructive: true }))) return;
    setBusy(true);
    try {
      setState(await send('', 'DELETE'));
      toast.success(t('disconnected'));
    } catch (error) {
      failed(error);
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'off') return null;
  return <CalendarCardView state={state} canConnect={canEdit} loadFailed={loadFailed && canEdit && mode === 'on'} busy={busy} onConnect={() => void connect()}
    onDisconnect={() => void disconnect()} onRetry={() => void load()} />;
}
