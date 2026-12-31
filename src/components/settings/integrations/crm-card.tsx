'use client';

// Settings > Integrations > CRM (v2.1-d): one group per CRM that can be connected here or still is. GET /api/integrations/crm is 404 while no
// CRM is switched on and none is stored; then the tile and the card stay hidden. Members see the status; admins connect, choose what is sent
// and read the log. No token ever reaches the browser.
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Contact, Loader2, Settings2, Unplug } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Switch } from '@/components/ui/switch';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { formatDate } from '@/lib/format/date';
import {
  CRM_ERROR_CODES, CRM_PROVIDER_AUTH, CRM_PROVIDER_NAMES, isCrmProvider, type CrmErrorCode, type CrmProvider, type CrmProviderDto,
} from '@/lib/integrations/crm/providers';
import { CRM_AI_WRITE_FIELDS_MAX } from '@/lib/integrations/crm/ai-write-fields';
import { SettingsGroup, SettingsSwitchRow } from '../settings-row';
import { CrmAiFieldsSheet } from './crm-ai-fields';
import { CrmBackfillSheet } from './crm-backfill';
import { CrmDisplayFieldsSheet } from './crm-display-fields';
import { CrmFieldMapSheet } from './crm-field-map';
import { CrmKeyForm } from './crm-key-form';
import { CrmSalesforceOptions } from './crm-salesforce-options';
import { salesforceOptionsOf } from '@/lib/integrations/crm/salesforce/choices';
import { CrmSyncLogSheet } from './crm-sync-log';

/** The CRMs to show, or null: switched off with nothing stored (404), or any error. */
export const loadCrmConnections = (): Promise<CrmProviderDto[] | null> =>
  authFetch('/api/integrations/crm', { cache: 'no-store' })
    .then(async (r) => (r.ok ? ((await r.json()) as { providers: CrmProviderDto[] }).providers : null))
    .catch(() => null);

/** The same for Settings: null until it arrives, so the tile and the card stay hidden. */
export function useCrmConnections(): { providers: CrmProviderDto[] | null; reload: () => void } {
  const [providers, setProviders] = useState<CrmProviderDto[] | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let live = true;
    void loadCrmConnections().then((next) => { if (live) setProviders(next); });
    return () => { live = false; };
  }, [turn]);
  const reload = useCallback(() => setTurn((n) => n + 1), []);
  return { providers, reload };
}

/** A route's refusal in the reader's language. */
export function useCrmErrorText(): (code: unknown) => string {
  const t = useTranslations('Crm.errors');
  return useCallback((code: unknown) =>
    (CRM_ERROR_CODES as readonly unknown[]).includes(code) ? t(code as CrmErrorCode) : t(code === 'plan_limit_reached' ? 'plan_limit' : 'generic'), [t]);
}

export function CrmCard({ providers, canEdit, onChanged }: { providers: CrmProviderDto[]; canEdit: boolean; onChanged: () => void }) {
  const t = useTranslations('Crm.card');
  const errorText = useCrmErrorText();
  const searchParams = useSearchParams();
  const provider = searchParams.get('crm'), result = searchParams.get('crm_result');
  useEffect(() => {
    if (!isCrmProvider(provider) || !result) return;
    if (result === 'connected') toast.success(t('connectedToast', { provider: CRM_PROVIDER_NAMES[provider] }));
    else toast.error(errorText(result));
  }, [provider, result, t, errorText]);
  return (
    <div className="space-y-6">
      {providers.map((entry) => <CrmProviderGroup key={entry.provider} entry={entry} canEdit={canEdit} onChanged={onChanged} />)}
    </div>
  );
}

/**
 * The sign-in choices sent with Connect: Salesforce's, and for Zoho { chat_link: true } when the connection already holds the change
 * access, so signing in again keeps the chat link working (v2.1-k). Null: no body.
 */
export function connectOptions(provider: CrmProvider, salesforce: unknown, settings: { chat_link_ready: boolean } | null): unknown {
  if (provider === 'salesforce') return salesforce;
  return provider === 'zoho' && settings?.chat_link_ready ? { chat_link: true } : null;
}

function CrmProviderGroup({ entry, canEdit, onChanged }: { entry: CrmProviderDto; canEdit: boolean; onChanged: () => void }) {
  const t = useTranslations('Crm.card');
  const ts = useTranslations('Crm.salesforce');
  const tDisplay = useTranslations('Crm.display');
  const tAi = useTranslations('Crm.aiFields');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const confirm = useConfirm();
  const errorText = useCrmErrorText();
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<'fields' | 'display' | 'ai' | 'log' | 'backfill' | null>(null);
  const { connection, available } = entry;
  const provider = CRM_PROVIDER_NAMES[entry.provider];
  const url = `/api/integrations/crm/${entry.provider}`;
  const settings = connection?.settings ?? null;
  const invalid = connection?.status === 'token_invalid';
  const withKeys = CRM_PROVIDER_AUTH[entry.provider] === 'keys';
  const salesforce = entry.provider === 'salesforce';
  const chosen = salesforceOptionsOf(settings?.provider_options);

  /** Runs one change; the answer's body, or null after showing what went wrong. */
  const send = async (path: string, init: RequestInit): Promise<Record<string, unknown> | null> => {
    setBusy(true);
    try {
      const res = await authFetch(path, init);
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok) return json;
      toast.error(errorText(json.code));
    } catch {
      toast.error(errorText(null));
    } finally {
      setBusy(false);
    }
    return null;
  };

  const connect = async () => {
    let options = chosen;
    const text = t('connectText', { provider });
    const body = salesforce ? <>{text}<CrmSalesforceOptions initial={chosen} connected={Boolean(connection)} onChange={(next) => { options = next; }} /></> : text;
    if (!(await confirm({ title: t('connectTitle', { provider }), body, confirmLabel: t('connect') }))) return;
    const sent = connectOptions(entry.provider, options, settings);
    const answer = await send(`${url}/connect`, { method: 'POST',
      ...(sent ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ options: sent }) } : {}) });
    if (typeof answer?.url === 'string') window.location.assign(answer.url);
  };
  const disconnect = async () => {
    const yes = await confirm({ title: t('disconnectTitle', { provider }), body: t('disconnectText', { provider }), confirmLabel: t('disconnect'), destructive: true });
    if (!yes || !(await send(url, { method: 'DELETE' }))) return;
    toast.success(t('disconnectedToast', { provider }));
    onChanged();
  };
  /** A plain on/off connection setting (no confirmation). */
  const setSwitch = async (field: 'push_new_contacts' | 'push_contact_changes' | 'log_calls' | 'call_recording_links', on: boolean) => {
    const answer = await send(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: on }) });
    if (answer) onChanged();
  };
  /** v2.1-i: turning a chat-log switch on copies message text to the CRM, so it is confirmed first; turning it off is not. */
  const setChatLog = async (field: 'log_chats' | 'log_ai_summaries', on: boolean) => {
    if (on && !(await confirm({ title: t('logConfirmTitle', { provider }), body: t('logConfirmText', { provider }) }))) return;
    const answer = await send(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: on }) });
    if (answer) onChanged();
  };
  /** left-b: turning it on lets Bodhinox write over fields of the CRM, so it is confirmed first; turning it off is not. */
  const setChanges = async (on: boolean) => {
    if (on && !(await confirm({ title: t('pushChangesConfirmTitle', { provider }), body: t('pushChangesConfirmText', { provider }) }))) return;
    await setSwitch('push_contact_changes', on);
  };

  return (
    <SettingsGroup
      title={<><Contact className="size-4" aria-hidden="true" /> {provider}
        {connection && !invalid && <Badge variant="secondary">{t('connected')}</Badge>}
        {invalid && <Badge variant="outline">{t('attention')}</Badge>}</>}
      footer={canEdit ? t('description', { provider }) : <>{t('description', { provider })} {t('readOnly')}</>}
      action={available && canEdit && !withKeys && (!connection || invalid) ? (
        <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={() => void connect()} disabled={busy}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {connection ? t('reconnect') : t('connect')}
        </Button>
      ) : undefined}
      more={[
        // Signing in again to the same organisation keeps the links, so that is how the choices are changed.
        ...(salesforce ? [{ label: ts('change'), icon: Settings2, disabled: busy, hidden: !canEdit || !available || !connection || invalid, onSelect: () => void connect() }] : []),
        { label: t('disconnect'), icon: Unplug, destructive: true, disabled: busy, hidden: !canEdit || !connection, onSelect: () => void disconnect() },
      ]}
    >
      {connection && (
        <GroupedListRow
          title={settings?.external_label ? t('connectedAs', { account: settings.external_label }) : provider}
          trailing={salesforce && settings?.provider_options
            ? <>{chosen.environment === 'sandbox' && <Badge variant="outline">{ts('sandbox')}</Badge>} <Badge variant="secondary">{ts(`${chosen.create_as}s`)}</Badge></> : undefined}
          subtitle={!available ? t('off', { provider }) : invalid ? <span className="text-destructive">{t('reconnectText', { provider })}</span>
            : settings?.last_synced_at ? t('lastSent', { when: formatDate(settings.last_synced_at, { style: 'datetime', locale, timeZone }) }) : undefined}
        />
      )}
      {available && canEdit && withKeys && <CrmKeyForm provider={entry.provider} status={connection?.status ?? null} onConnected={onChanged} />}
      {canEdit && settings && (
        <>
          <SettingsSwitchRow title={t('push')} description={t('pushText')}
            control={<Switch checked={settings.push_new_contacts} disabled={busy} onCheckedChange={(on) => void setSwitch('push_new_contacts', on)} aria-label={t('push')} />} />
          {available && !invalid && settings.backfill && <>
            <SettingsSwitchRow title={t('pushChanges')} description={t(settings.backfill.changes_ready ? 'pushChangesText' : 'pushChangesReconnect', { provider })}
              control={<Switch checked={settings.backfill.push_contact_changes} disabled={busy || (!settings.backfill.changes_ready && !settings.backfill.push_contact_changes)}
                onCheckedChange={(on) => void setChanges(on)} aria-label={t('pushChanges')} />} />
            <GroupedListRow title={t('backfill')} chevron onClick={() => setSheet('backfill')} />
            <CrmBackfillSheet provider={entry.provider} open={sheet === 'backfill'} onClose={() => setSheet(null)} />
          </>}
          {available && !invalid && settings.chat_log && <>
            <SettingsSwitchRow title={t('logChats')} description={t('logChatsText', { provider })}
              control={<Switch checked={settings.chat_log.log_chats} disabled={busy} onCheckedChange={(on) => void setChatLog('log_chats', on)} aria-label={t('logChats')} />} />
            <SettingsSwitchRow title={t('logSummaries')} description={t('logSummariesText', { provider })}
              control={<Switch checked={settings.chat_log.log_ai_summaries} disabled={busy} onCheckedChange={(on) => void setChatLog('log_ai_summaries', on)}
                aria-label={t('logSummaries')} />} />
          </>}
          {available && !invalid && settings.call_log && <>
            <SettingsSwitchRow title={t('logCalls')} description={t('logCallsText')}
              control={<Switch checked={settings.call_log.log_calls} disabled={busy} onCheckedChange={(on) => void setSwitch('log_calls', on)} aria-label={t('logCalls')} />} />
            <SettingsSwitchRow title={t('callRecordingLinks')} description={t('callRecordingLinksText')}
              control={<Switch checked={settings.call_log.call_recording_links} disabled={busy || !settings.call_log.log_calls}
                onCheckedChange={(on) => void setSwitch('call_recording_links', on)} aria-label={t('callRecordingLinks')} />} />
          </>}
          {available && !invalid && <GroupedListRow title={t('chooseFields')} subtitle={t('fieldsCount', { count: settings.field_map.length })} chevron onClick={() => setSheet('fields')} />}
          {available && !invalid && <GroupedListRow title={tDisplay('row')} chevron
            subtitle={<>{tDisplay('rowCount', { count: settings.display_fields.length })}{!!settings.ai_read_fields?.length && <> · {tDisplay('aiCount', { count: settings.ai_read_fields.length })}</>}</>}
            onClick={() => setSheet('display')} />}
          {/* v3.4-e. Without the access to change a record nothing could be written: the row says where to allow it. A saved list can still be opened. */}
          {available && !invalid && settings.ai_write_fields && (settings.chat_link_ready || settings.ai_write_fields.length > 0
            ? <GroupedListRow title={tAi('title')} subtitle={tAi('count', { count: settings.ai_write_fields.length, max: CRM_AI_WRITE_FIELDS_MAX })} chevron onClick={() => setSheet('ai')} />
            : <GroupedListRow title={tAi('title')} subtitle={t('pushChangesReconnect', { provider })} />)}
          <GroupedListRow title={t('viewLog')} chevron onClick={() => setSheet('log')} />
          <CrmFieldMapSheet provider={entry.provider} saved={settings.field_map} savedChatLink={settings.chat_link_field} chatLinkReady={settings.chat_link_ready}
            aiFields={settings.ai_write_fields} open={sheet === 'fields'} onClose={() => setSheet(null)}
            onSaved={() => { setSheet(null); onChanged(); }} />
          <CrmDisplayFieldsSheet provider={entry.provider} saved={settings.display_fields} savedAi={settings.ai_read_fields} open={sheet === 'display'} onClose={() => setSheet(null)}
            onSaved={() => { setSheet(null); onChanged(); }} />
          {settings.ai_write_fields && <CrmAiFieldsSheet provider={entry.provider} saved={settings.ai_write_fields} open={sheet === 'ai'} onClose={() => setSheet(null)}
            onSaved={() => { setSheet(null); onChanged(); }} />}
          <CrmSyncLogSheet provider={entry.provider} open={sheet === 'log'} onClose={() => setSheet(null)} />
        </>
      )}
    </SettingsGroup>
  );
}
