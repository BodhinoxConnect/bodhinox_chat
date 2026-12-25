'use client';

// The workspace's own Exotel account. The API key and token are sent once, tested by the server and never come back: their fields start
// empty, also when a connection exists.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { KeyRound, Loader2, Unplug } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { useFormatter } from '@/lib/format/use-formatter';
import { SMS_DAILY_LIMIT_DEFAULT, SMS_DAILY_LIMIT_MAX } from '@/lib/sms/config';
import type { SmsConnectionDto } from '@/lib/sms/connection';
import { SMS_REGIONS, type SmsRegion } from '@/lib/sms/types';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';
import { useSmsChange, useSmsErrorText } from './sms-client';

export const entityIdOk = (value: string) => /^[0-9]{10,25}$/.test(value.trim());
export const dailyLimitOk = (value: string) => /^[0-9]{1,6}$/.test(value.trim()) && Number(value) >= 1 && Number(value) <= SMS_DAILY_LIMIT_MAX;

/** Disconnect with its confirmation; the server allows it also while SMS is switched off. */
function useDisconnect(onDone: () => void) {
  const t = useTranslations('Sms.connection');
  const confirm = useConfirm();
  const { busy, change } = useSmsChange();
  const disconnect = async () => {
    if (!(await confirm({ title: t('disconnectTitle'), body: t('disconnectText'), confirmLabel: t('disconnect'), destructive: true }))) return;
    if (!(await change('connection', 'DELETE'))) return;
    toast.success(t('disconnectedToast'));
    onDone();
  };
  return { label: t('disconnect'), icon: Unplug, destructive: true, disabled: busy, onSelect: () => void disconnect() };
}

/** While SMS is switched off the server does not say whether an account is connected, so an admin can always remove it. */
export function SwitchedOffCard({ admin, onChanged }: { admin: boolean; onChanged: () => void }) {
  const t = useTranslations('Sms');
  const disconnect = useDisconnect(onChanged);
  return (
    <SettingsGroup title={admin ? t('connection.title') : undefined} moreLabel={t('connection.more')} more={admin ? [disconnect] : undefined}>
      <SettingsBlock><p role="status" className="text-sm text-muted-foreground">{t('switchedOff')}</p></SettingsBlock>
    </SettingsGroup>
  );
}

export function ConnectionCard({ connection, locked, onChanged }: { connection: SmsConnectionDto | null; locked: boolean; onChanged: () => void }) {
  const t = useTranslations('Sms.connection');
  const format = useFormatter();
  const errorText = useSmsErrorText();
  /** null: the key form was not opened, or there is nothing to go back to. */
  const [replacing, setReplacing] = useState<boolean | null>(null);
  const disconnect = useDisconnect(() => { setReplacing(null); onChanged(); });
  const refused = connection?.status === 'key_invalid';

  return (
    <SettingsGroup
      title={<>{t('title')}{connection && (refused ? <Badge variant="destructive">{t('attention')}</Badge> : <Badge variant="secondary">{t('connected')}</Badge>)}</>}
      footer={t('footer')}
      moreLabel={t('more')}
      more={[{ ...disconnect, hidden: !connection }]}
    >
      {!connection && <SettingsBlock><p className="text-sm text-muted-foreground">{t('none')}</p></SettingsBlock>}
      {refused && <SettingsBlock><p role="alert" className="text-sm text-destructive">{t('keyRefused')}</p></SettingsBlock>}
      {connection && (
        <GroupedListRow title={<span className="break-all">{t('account', { account: connection.account_sid })}</span>}
          subtitle={<span className="whitespace-normal">{[t(`regions.${connection.region}`), connection.last_sent_at
            ? t('lastSent', { when: format.dateTime(new Date(connection.last_sent_at), { dateStyle: 'medium', timeStyle: 'short' }) }) : t('neverSent')].join(' · ')}</span>} />
      )}
      {connection && !refused && connection.last_error_code && (
        <SettingsBlock><p className="text-xs text-muted-foreground">{t('lastRefusal', { reason: errorText(connection.last_error_code) })}</p></SettingsBlock>
      )}
      {connection && !refused && !replacing && (
        <>
          <LimitsForm key={`${connection.dlt_entity_id} ${connection.daily_limit}`} connection={connection} locked={locked} onSaved={onChanged} />
          {!locked && <ReplaceKeyRow focus={replacing === false} onClick={() => setReplacing(true)} />}
        </>
      )}
      {!locked && (!connection || refused || replacing) && (
        <KeyForm connection={connection} onCancel={replacing && !refused ? () => setReplacing(false) : undefined} onConnected={() => { setReplacing((open) => (open ? false : null)); onChanged(); }} />
      )}
    </SettingsGroup>
  );
}

/** Takes the focus back when the key form it opened has closed. */
function ReplaceKeyRow({ focus, onClick }: { focus: boolean; onClick: () => void }) {
  const t = useTranslations('Sms.connection');
  const row = useRef<HTMLDivElement>(null);
  const focusAtOpen = useRef(focus);
  useEffect(() => { if (focusAtOpen.current) row.current?.querySelector('button')?.focus(); }, []);
  return <div ref={row} className={SETTINGS_ROW_HAIRLINE}><GroupedListRow title={t('replaceKey')} chevron onClick={onClick} /></div>;
}

/** The DLT entity id and the daily limit, in both forms. */
function LimitRows({ entity, limit, disabled, onEntity, onLimit }: {
  entity: string; limit: string; disabled: boolean; onEntity: (value: string) => void; onLimit: (value: string) => void;
}) {
  const t = useTranslations('Sms.connection');
  const badEntity = entity.trim() !== '' && !entityIdOk(entity);
  const badLimit = !dailyLimitOk(limit);
  return (
    <>
      <SettingsRow label={t('entity')} hint={t('entityHint')} htmlFor="sms-entity" error={badEntity ? t('entityError') : null}>
        <Input id="sms-entity" value={entity} inputMode="numeric" autoComplete="off" maxLength={40} aria-invalid={badEntity || undefined} disabled={disabled}
          onChange={(e) => onEntity(e.target.value)} />
      </SettingsRow>
      <SettingsRow label={t('limit')} hint={t('limitHint')} htmlFor="sms-limit" error={badLimit ? t('limitError', { max: SMS_DAILY_LIMIT_MAX }) : null}>
        <Input id="sms-limit" value={limit} inputMode="numeric" autoComplete="off" maxLength={7} aria-invalid={badLimit || undefined} disabled={disabled}
          onChange={(e) => onLimit(e.target.value)} />
      </SettingsRow>
    </>
  );
}

function LimitsForm({ connection, locked, onSaved }: { connection: SmsConnectionDto; locked: boolean; onSaved: () => void }) {
  const t = useTranslations('Sms.connection');
  const { busy, change } = useSmsChange();
  const [entity, setEntity] = useState(connection.dlt_entity_id);
  const [limit, setLimit] = useState(String(connection.daily_limit));
  const changed = entity.trim() !== connection.dlt_entity_id || limit.trim() !== String(connection.daily_limit);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!(await change('connection', 'POST', { dlt_entity_id: entity.trim(), daily_limit: Number(limit) }))) return;
    toast.success(t('savedToast'));
    onSaved();
  };
  return (
    <form className={SETTINGS_ROW_HAIRLINE} onSubmit={(event) => void save(event)}>
      <LimitRows entity={entity} limit={limit} disabled={busy || locked} onEntity={setEntity} onLimit={setLimit} />
      {changed && (
        <SettingsBlock className="flex justify-end">
          <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || locked || !entityIdOk(entity) || !dailyLimitOk(limit)}>
            {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}{t('save')}
          </Button>
        </SettingsBlock>
      )}
    </form>
  );
}

function KeyForm({ connection, onCancel, onConnected }: { connection: SmsConnectionDto | null; onCancel?: () => void; onConnected: () => void }) {
  const t = useTranslations('Sms.connection');
  const { busy, change } = useSmsChange();
  const [sid, setSid] = useState(connection?.account_sid ?? '');
  const [region, setRegion] = useState<SmsRegion>(connection?.region ?? 'in');
  const [apiKey, setApiKey] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [entity, setEntity] = useState(connection?.dlt_entity_id ?? '');
  const [limit, setLimit] = useState(String(connection?.daily_limit ?? SMS_DAILY_LIMIT_DEFAULT));
  const ready = !!sid.trim() && !!apiKey.trim() && !!apiToken.trim() && entityIdOk(entity) && dailyLimitOk(limit);

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    const saved = await change('connection', 'POST', { account_sid: sid.trim(), region, api_key: apiKey.trim(), api_token: apiToken.trim(),
      dlt_entity_id: entity.trim(), daily_limit: Number(limit) });
    setApiKey('');
    setApiToken('');
    if (!saved) return;
    toast.success(t('connectedToast'));
    onConnected();
  };
  const secret = { type: 'password', autoComplete: 'new-password', spellCheck: false, autoCapitalize: 'none', maxLength: 200, disabled: busy } as const;
  return (
    <form className={SETTINGS_ROW_HAIRLINE} onSubmit={(event) => void connect(event)}>
      <SettingsBlock><p className="text-xs text-muted-foreground">{t('where')}</p></SettingsBlock>
      <SettingsRow label={t('sid')} htmlFor="sms-sid">
        <Input id="sms-sid" autoFocus={!!onCancel} value={sid} spellCheck={false} autoCapitalize="none" autoComplete="off" maxLength={64} disabled={busy} onChange={(e) => setSid(e.target.value)} />
      </SettingsRow>
      <SettingsRow label={t('region')} hint={t('regionHint')} htmlFor="sms-region">
        <OptionSelect id="sms-region" value={region} disabled={busy} onValueChange={(v) => setRegion(v as SmsRegion)}
          options={SMS_REGIONS.map((value) => ({ value, label: t(`regions.${value}`) }))} />
      </SettingsRow>
      <SettingsRow label={t('apiKey')} htmlFor="sms-api-key"><Input id="sms-api-key" {...secret} value={apiKey} onChange={(e) => setApiKey(e.target.value)} /></SettingsRow>
      <SettingsRow label={t('apiToken')} htmlFor="sms-api-token"><Input id="sms-api-token" {...secret} value={apiToken} onChange={(e) => setApiToken(e.target.value)} /></SettingsRow>
      <LimitRows entity={entity} limit={limit} disabled={busy} onEntity={setEntity} onLimit={setLimit} />
      <SettingsBlock className="flex flex-wrap justify-end gap-2">
        {onCancel && <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={onCancel}>{t('cancel')}</Button>}
        <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !ready}>
          {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <KeyRound className="size-3.5" aria-hidden />}
          {connection ? t('saveKey') : t('connect')}
        </Button>
      </SettingsBlock>
    </form>
  );
}
