'use client';

/**
 * Settings › WhatsApp › Conversations (ie-a): quiet hours and the weekly limit for automated marketing messages
 * (GET/PUT /api/account/send-guard). Nothing while SEND_GUARD_ENABLED is off. Members see the values; admins and
 * owners change them.
 */

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useCan } from '@/hooks/use-can';
import { useSendGuard, type SendGuardData } from '@/hooks/use-send-guard';
import { authFetch } from '@/lib/auth/client';
import type { SendGuardSettingsJson } from '@/lib/send-guard/settings';
import { SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from './settings-row';

export function SendGuardCard({ className }: { className?: string }) {
  const data = useSendGuard();
  return data ? <SendGuardForm data={data} className={className} /> : null;
}

/** The PUT body: an empty limit field is no limit; anything else is checked by the server. */
export function sendGuardBody(form: SendGuardSettingsJson, limit: string): SendGuardSettingsJson {
  return { ...form, weekly_marketing_limit: limit.trim() === '' ? null : Number(limit) };
}

/** The sendGuard text key (and the field it names) for a refused save. */
export function sendGuardErrorText(code: unknown): { key: 'invalidQuietHours' | 'missingTime' | 'invalidLimit' | 'saveFailed'; field?: 'from' | 'until' } {
  switch (code) {
    case 'invalid_quiet_hours': return { key: 'invalidQuietHours' };
    case 'missing_quiet_start': return { key: 'missingTime', field: 'from' };
    case 'missing_quiet_end': return { key: 'missingTime', field: 'until' };
    case 'invalid_limit': return { key: 'invalidLimit' };
    default: return { key: 'saveFailed' };
  }
}

export function SendGuardForm({ data, className = 'mt-10' }: { data: SendGuardData; className?: string }) {
  const t = useTranslations('SettingsRedesign.sendGuard');
  const canEdit = useCan('edit-settings', 'settings');
  const [form, setForm] = useState(data.settings);
  const [limit, setLimit] = useState(data.settings.weekly_marketing_limit?.toString() ?? '');
  const [saving, setSaving] = useState(false);
  const editable = canEdit && !saving;
  const set = (patch: Partial<SendGuardSettingsJson>) => setForm((current) => ({ ...current, ...patch }));

  const save = async () => {
    setSaving(true);
    try {
      const res = await authFetch('/api/account/send-guard', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sendGuardBody(form, limit)),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        const { key, field } = sendGuardErrorText(json?.code);
        toast.error(t(key, { max: data.limits.weekly_max, field: field ? t(field) : '' }));
        return;
      }
      setForm(json.settings);
      setLimit(json.settings.weekly_marketing_limit?.toString() ?? '');
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const time = (id: string, key: 'quiet_start' | 'quiet_end', label: string) => (
    <SettingsRow label={label} htmlFor={id}>
      <Input id={id} type="time" className="w-32" value={form[key]} disabled={!editable} onChange={(e) => set({ [key]: e.target.value })} />
    </SettingsRow>
  );

  return (
    <SettingsGroup id="send-guard" className={className} title={t('title')}>
      <SettingsSwitchRow title={t('quietHours')} description={t('zoneNote', { zone: data.time_zone })}
        control={<Switch checked={form.quiet_hours_enabled} disabled={!editable} aria-label={t('quietHours')}
          onCheckedChange={(on) => set({ quiet_hours_enabled: on })} />} />
      {form.quiet_hours_enabled && time('send-guard-from', 'quiet_start', t('from'))}
      {form.quiet_hours_enabled && time('send-guard-until', 'quiet_end', t('until'))}
      <SettingsRow label={t('weeklyLimit')} htmlFor="send-guard-limit">
        <Input id="send-guard-limit" type="number" inputMode="numeric" min={1} max={data.limits.weekly_max} step={1} className="w-32"
          placeholder={t('noLimit')} value={limit} disabled={!editable} onChange={(e) => setLimit(e.target.value)} />
      </SettingsRow>
      <SettingsBlock className="space-y-3">
        <p className="text-xs text-muted-foreground">{t('scope')}</p>
        <p className="text-xs text-muted-foreground">{t('neverHeld')}</p>
        <p className="text-xs text-muted-foreground">{t('alreadyWaiting')}</p>
        {canEdit ? (
          <div className="flex justify-end">
            <Button type="button" className="min-h-11 sm:min-h-9" disabled={!editable} onClick={() => void save()}>
              {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden />} {t('save')}
            </Button>
          </div>
        ) : <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>}
      </SettingsBlock>
    </SettingsGroup>
  );
}
