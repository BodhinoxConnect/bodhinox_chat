'use client';

// Settings > Login & security, for admins and owners (v1.4-p, LOGIN_DEVICE_ALERTS_ENABLED and its build-time
// mirror): whether new devices need approval (the owner changes it), and where lower-role members are signed in.
import { useCallback, useEffect, useState } from 'react';
import { MonitorSmartphone, ShieldCheck } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import type { MemberSession } from '@/lib/auth/device-sessions';
import { useFormatter } from '@/lib/format/use-formatter';
import { countryName } from '@/lib/geo/country';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsRow } from './settings-row';

const REFUSALS: Record<string, 'emailMissing' | 'signInAgain'> = { email_unavailable: 'emailMissing', sign_in_again: 'signInAgain' };

export function NewDeviceApprovalCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('Settings.security.deviceApproval');
  const [on, setOn] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    authFetch('/api/account/security', { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((answer) => { if (live && answer) setOn(answer.approveNewDevices === true); })
      // The state is unknown, so the card stays hidden rather than showing a wrong switch.
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  const save = async (next: boolean) => {
    setSaving(true);
    try {
      const response = await authFetch('/api/account/security', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approveNewDevices: next }),
      });
      const answer = await response.json().catch(() => null);
      if (response.ok) {
        setOn(answer?.approveNewDevices === true);
        toast.success(t('saved'));
      } else toast.error(t(REFUSALS[answer?.error?.code] ?? 'failed'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setSaving(false);
    }
  };

  if (on === null) return null;
  return (
    <SettingsGroup icon={ShieldCheck} title={t('title')} footer={canEdit ? t('description') : `${t('description')} ${t('readOnly')}`}>
      <SettingsRow label={t('label')} htmlFor="approve-new-devices">
        <Switch id="approve-new-devices" checked={on} onCheckedChange={(next) => void save(next)} disabled={!canEdit || saving} />
      </SettingsRow>
    </SettingsGroup>
  );
}

export function MemberSessionsCard() {
  const t = useTranslations('Settings.security.memberSessions');
  const tDevices = useTranslations('Settings.security.devices');
  const confirm = useConfirm();
  const tRoles = useTranslations('Settings.roles');
  const format = useFormatter();
  const locale = useLocale();
  const [sessions, setSessions] = useState<MemberSession[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const response = await authFetch('/api/account/members/sessions', { cache: 'no-store' });
    if (!response.ok) throw new Error('load failed');
    setSessions((await response.json()).sessions);
  }, []);
  useEffect(() => {
    load().catch(() => setMessage(t('loadFailed')));
  }, [load, t]);

  async function revoke(id: string) {
    setBusy(true);
    setMessage(null);
    try {
      const response = await authFetch(`/api/account/members/sessions?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      // 404: it ended in the meantime; the reloaded list shows that.
      if (!response.ok && response.status !== 404) setMessage(t('revokeFailed'));
      await load();
    } catch {
      setMessage(t('revokeFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsGroup icon={MonitorSmartphone} title={t('title')} footer={t('description')}>
      {sessions?.map((session) => (
        <div key={session.id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-3 px-4 py-2.5')}>
          <MonitorSmartphone className="text-muted-foreground size-5 shrink-0" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">
              <Bdi>{session.name || session.email}</Bdi>
              <span className="text-muted-foreground ms-2 text-xs font-normal">{tRoles(session.role)}</span>
            </p>
            <p className="text-muted-foreground text-xs">
              {[
                session.browser ?? tDevices('unknownBrowser'),
                session.os ?? tDevices('unknownOs'),
                session.ip && tDevices('ip', { ip: session.ip }),
                session.country && countryName(locale, session.country),
              ].filter(Boolean).join(' · ')}
            </p>
            <p className="text-muted-foreground text-xs">
              {tDevices('activity', {
                lastUsed: format.relativeTime(new Date(session.lastUsedAt), new Date()),
                signedIn: format.dateTime(new Date(session.createdAt), { dateStyle: 'medium' }),
              })}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 text-destructive sm:min-h-8"
            disabled={busy}
            aria-label={t('signOutNamed', { name: session.name || session.email })}
            onClick={async () => {
              // Someone else's browser: ask first.
              const name = session.name || session.email;
              const ok = await confirm({ title: t('confirmSignOut', { name }), body: t('confirmSignOutBody'), confirmLabel: t('signOut'), destructive: true });
              if (ok) void revoke(session.id);
            }}
          >
            {t('signOut')}
          </Button>
        </div>
      ))}
      {(message || !sessions?.length) && (
        <SettingsBlock className="py-3">
          <p role="status" className="text-muted-foreground text-sm">{message ?? (sessions ? t('empty') : t('loading'))}</p>
        </SettingsBlock>
      )}
    </SettingsGroup>
  );
}
