'use client';

// Settings > Login & security, for admins and owners (v1.4-s, IP_ALLOWLIST_ENABLED and its build-time mirror): the
// addresses the team may sign in from. Only the owner changes them; the list is saved as a whole.
import { useEffect, useState } from 'react';
import { Globe, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Bdi, Ltr } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import type { IpAllowlist, IpEntry } from '@/lib/auth/ip-allowlist';
import { IP_ALLOWLIST_MAX } from '@/lib/auth/ip-allowlist-config';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsRow } from './settings-row';

export type IpAllowlistAnswer = IpAllowlist & { currentIp: string | null; suggestedRange: string | null };
const URL = '/api/account/ip-allowlist';
const EMPTY: IpEntry = { range: '', label: '' };
const ERRORS = {
  invalid_range: 'invalidRange',
  list_empty: 'listEmpty',
  ip_unknown: 'ipUnknown',
  current_ip_excluded: 'currentIpExcluded',
} as const;

/** The list with one more entry: nothing typed, a repeat or a full list changes nothing. The server checks the address. */
export function withEntry(entries: IpEntry[], entry: IpEntry): IpEntry[] {
  const range = entry.range.trim();
  if (!range || entries.length >= IP_ALLOWLIST_MAX || entries.some((one) => one.range === range)) return entries;
  return [...entries, { range, label: entry.label.trim() }];
}

export function IpAllowlistCard({ canEdit }: { canEdit: boolean }) {
  const [loaded, setLoaded] = useState<IpAllowlistAnswer | null>(null);

  useEffect(() => {
    let live = true;
    authFetch(URL, { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      // Unknown state: the card stays hidden rather than showing a wrong list.
      .then((answer) => { if (live && answer) setLoaded(answer as IpAllowlistAnswer); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  return loaded && <IpAllowlistForm loaded={loaded} canEdit={canEdit} />;
}

export function IpEntryRow({ entry, error, disabled, onRemove }: { entry: IpEntry; error?: string; disabled?: boolean; onRemove?: () => void }) {
  const t = useTranslations('Settings.security.ipAllowlist');
  return (
    <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-3 px-4 py-2.5 @2xl:px-6')}>
      <div className="min-w-0 flex-1">
        <p className={cn('truncate text-sm font-medium', error && 'text-destructive')}><Ltr>{entry.range}</Ltr></p>
        {entry.label && <p className="text-muted-foreground truncate text-xs"><Bdi>{entry.label}</Bdi></p>}
        {error && <p role="alert" className="text-destructive text-xs">{error}</p>}
      </div>
      {onRemove && (
        <Button type="button" variant="ghost" size="icon" className="size-11 sm:size-9" disabled={disabled}
          aria-label={t('remove', { address: entry.range })} onClick={onRemove}>
          <X aria-hidden />
        </Button>
      )}
    </div>
  );
}

export function IpAllowlistForm({ loaded, canEdit }: { loaded: IpAllowlistAnswer; canEdit: boolean }) {
  const t = useTranslations('Settings.security.ipAllowlist');
  const [state, setState] = useState(loaded);
  const [draft, setDraft] = useState<IpEntry>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ text: string; index?: number } | null>(null);
  const { entries } = state;
  const full = entries.length >= IP_ALLOWLIST_MAX;
  const change = (next: Partial<IpAllowlist>) => {
    setError(null);
    setState({ ...state, ...next });
  };
  const add = (entry: IpEntry) => change({ entries: withEntry(entries, entry) });

  async function save() {
    // An address typed but not yet added is part of what the owner means to save.
    const list = withEntry(entries, draft);
    change({ entries: list });
    setDraft(EMPTY);
    setSaving(true);
    try {
      const response = await authFetch(URL, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: state.enabled, applyToApiKeys: state.applyToApiKeys, entries: list }),
      });
      const answer = await response.json().catch(() => null);
      if (response.ok) {
        setState(answer as IpAllowlistAnswer);
        toast.success(t('saved'));
        return;
      }
      const key = ERRORS[answer?.error?.code as keyof typeof ERRORS];
      if (key) setError({ text: t(key), index: answer.error.index });
      else toast.error(t('failed'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsGroup icon={Globe} title={t('title')} footer={canEdit ? t('description') : `${t('description')} ${t('readOnly')}`} testId="ip-allowlist">
      <SettingsRow label={t('currentIp')} hint={t('currentIpHint')}>
        <p className="text-sm font-medium tabular-nums sm:text-end @2xl:pt-2 @2xl:text-start">{state.currentIp ? <Ltr>{state.currentIp}</Ltr> : t('currentIpUnknown')}</p>
      </SettingsRow>
      <SettingsRow label={t('enabled')} htmlFor="ip-allowlist-enabled">
        <Switch id="ip-allowlist-enabled" checked={state.enabled} disabled={!canEdit || saving}
          onCheckedChange={(enabled) => change({ enabled })} />
      </SettingsRow>
      {entries.map((entry, index) => (
        <IpEntryRow key={`${index}:${entry.range}`} entry={entry} error={error?.index === index ? error.text : undefined} disabled={saving}
          onRemove={canEdit ? () => change({ entries: entries.filter((_, i) => i !== index) }) : undefined} />
      ))}
      {canEdit && (
        <SettingsBlock>
          {/* Visible labels above each field (a placeholder alone disappears while typing). */}
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); add(draft); setDraft(EMPTY); }}>
            <div className="flex min-w-40 flex-1 flex-col gap-1.5">
              <Label htmlFor="ip-allowlist-range">{t('address')}</Label>
              <Input id="ip-allowlist-range" dir="ltr" placeholder="203.0.113.0/24" maxLength={50}
                value={draft.range} disabled={full} onChange={(event) => setDraft({ ...draft, range: event.target.value })} />
            </div>
            <div className="flex min-w-40 flex-1 flex-col gap-1.5">
              <Label htmlFor="ip-allowlist-name">{t('label')}</Label>
              <Input id="ip-allowlist-name" maxLength={60}
                value={draft.label} disabled={full} onChange={(event) => setDraft({ ...draft, label: event.target.value })} />
            </div>
            <Button type="submit" variant="outline" className="min-h-11 sm:min-h-9" disabled={saving || full || !draft.range.trim()}>{t('add')}</Button>
          </form>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            {state.suggestedRange && (
              <Button type="button" variant="link" size="sm" className="px-0" disabled={saving || full}
                onClick={() => add({ range: state.suggestedRange!, label: '' })}>
                {t('addCurrent')}
              </Button>
            )}
            <span className="text-muted-foreground ms-auto text-xs">{t('count', { count: entries.length, max: IP_ALLOWLIST_MAX })}</span>
          </div>
        </SettingsBlock>
      )}
      <SettingsRow label={t('apiKeys')} hint={t('apiKeysHint')} htmlFor="ip-allowlist-api-keys">
        <Switch id="ip-allowlist-api-keys" checked={state.applyToApiKeys} disabled={!canEdit || saving}
          onCheckedChange={(applyToApiKeys) => change({ applyToApiKeys })} />
      </SettingsRow>
      {canEdit && (
        <SettingsBlock className="flex flex-wrap items-center justify-end gap-3">
          {error && error.index === undefined && <p role="alert" className="text-destructive me-auto text-sm">{error.text}</p>}
          <Button type="button" disabled={saving} onClick={() => void save()}>{t('save')}</Button>
        </SettingsBlock>
      )}
    </SettingsGroup>
  );
}
