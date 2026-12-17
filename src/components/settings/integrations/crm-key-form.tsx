'use client';

// Where an admin pastes the keys of a CRM without a sign-in page: LeadSquared (v2.1-g). The server tests the keys before it stores them.
// No key ever comes back: the fields start empty, also when a connection exists.
import { useState } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { authFetch } from '@/lib/auth/client';
import { CRM_PROVIDER_NAMES, type CrmConnectionStatus, type CrmProvider } from '@/lib/integrations/crm/providers';
import { SettingsBlock, SettingsRow } from '../settings-row';
import { useCrmErrorText } from './crm-card';

export interface CrmKeys { host: string; access_key: string; secret_key: string; activity_code: string }
export const NO_KEYS: CrmKeys = { host: '', access_key: '', secret_key: '', activity_code: '' };

/** Asks first, then sends the keys. 'cancelled', 'connected', or the route's refusal. */
export async function submitCrmKeys(provider: CrmProvider, keys: CrmKeys, ask: () => Promise<boolean>): Promise<'cancelled' | 'connected' | { refused: unknown }> {
  if (!(await ask())) return 'cancelled';
  try {
    const body = Object.fromEntries(Object.entries(keys).map(([name, value]) => [name, value.trim()]));
    const res = await authFetch(`/api/integrations/crm/${provider}/connect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return res.ok ? 'connected' : { refused: ((await res.json().catch(() => ({}))) as { code?: unknown }).code };
  } catch {
    return { refused: null };
  }
}

/** What stays in the fields: nothing once connected, everything but the secret key after a refusal. */
export const keysAfter = (keys: CrmKeys, connected: boolean): CrmKeys => (connected ? NO_KEYS : { ...keys, secret_key: '' });

/** `status` is null without a connection. With a working one the fields stay folded behind "Replace keys". */
export function CrmKeyForm({ provider, status, onConnected }: { provider: CrmProvider; status: CrmConnectionStatus | null; onConnected: () => void }) {
  const t = useTranslations('Crm.leadsquared');
  const tc = useTranslations('Crm.card');
  const confirm = useConfirm();
  const errorText = useCrmErrorText();
  const [keys, setKeys] = useState<CrmKeys>(NO_KEYS);
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const name = CRM_PROVIDER_NAMES[provider];

  if (status === 'active' && !opened) return <GroupedListRow title={t('replaceKeys')} chevron onClick={() => setOpened(true)} />;

  const submit = async () => {
    setBusy(true);
    const text = tc('connectText', { provider: name });
    const outcome = await submitCrmKeys(provider, keys, () => confirm(status
      ? { title: t('replaceTitle'), body: `${text} ${t('replaceWarning')}`, confirmLabel: t('replace') }
      : { title: tc('connectTitle', { provider: name }), body: text, confirmLabel: t('connect') }));
    setBusy(false);
    if (outcome === 'cancelled') return;
    setKeys(keysAfter(keys, outcome === 'connected'));
    if (outcome !== 'connected') { toast.error(errorText(outcome.refused)); return; }
    setOpened(false);
    toast.success(tc('connectedToast', { provider: name }));
    onConnected();
  };
  const field = (key: keyof CrmKeys, label: string, props: React.ComponentProps<typeof Input>, hint?: string) => (
    <SettingsRow label={label} hint={hint} htmlFor={`crm-${provider}-${key}`}>
      <Input id={`crm-${provider}-${key}`} value={keys[key]} spellCheck={false} autoCapitalize="none" autoComplete="off" maxLength={200} disabled={busy}
        {...props} onChange={(e) => { const { value } = e.target; setKeys((k) => ({ ...k, [key]: value })); }} />
    </SettingsRow>
  );
  const ready = !busy && !!keys.host.trim() && !!keys.access_key.trim() && !!keys.secret_key.trim();
  return (
    <>
      <SettingsBlock className="space-y-1 text-xs text-muted-foreground">
        <p>{t('where')}</p>
        {status && <p>{t('replaceWarning')}</p>}
      </SettingsBlock>
      {field('host', t('host'), { placeholder: 'api-in21.leadsquared.com' })}
      {field('access_key', t('accessKey'), { type: 'password', autoComplete: 'new-password' })}
      {field('secret_key', t('secretKey'), { type: 'password', autoComplete: 'new-password' })}
      {field('activity_code', t('activityCode'), { inputMode: 'numeric', maxLength: 5 }, t('activityHint'))}
      <SettingsBlock className="flex flex-wrap justify-end gap-2">
        {status === 'active' && (
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => { setKeys(NO_KEYS); setOpened(false); }}>
            {t('cancel')}
          </Button>
        )}
        <Button type="button" size="sm" className="min-h-11 sm:min-h-8" disabled={!ready} onClick={() => void submit()}>
          {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <KeyRound className="size-3.5" aria-hidden="true" />}
          {status ? t('replace') : t('connect')}
        </Button>
      </SettingsBlock>
    </>
  );
}
