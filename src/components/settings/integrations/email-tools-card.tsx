'use client';

// Settings > Integrations > Mailchimp (v2.4-g). Shown only with NEXT_PUBLIC_EMAIL_TOOLS_ENABLED; hidden again when the GET answers
// anything but 200 (404 while EMAIL_TOOLS_ENABLED is off, 403 for a member who is not an admin). An admin pastes the API key (never
// shown again: the field starts empty and is cleared after saving), chooses the audience, reads the recent pushes and disconnects.
import { useCallback, useEffect, useState } from 'react';
import { KeyRound, Loader2, Mail, Unplug } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { formatDate } from '@/lib/format/date';
import { EMAIL_TOOL_ERROR_CODES, EMAIL_TOOL_PUSH_CODES } from '@/lib/integrations/email-tools/config';
import type { EmailToolConnectionDto, EmailToolPushDto } from '@/lib/integrations/email-tools/connection';
import type { MailchimpList } from '@/lib/integrations/email-tools/mailchimp';
import { SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';

const BASE = '/api/integrations/email-tools';
const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** The connection (null: none), or undefined while it is hidden. */
async function loadConnection(): Promise<EmailToolConnectionDto | null | undefined> {
  try {
    const res = await authFetch(BASE, { cache: 'no-store' });
    return res.ok ? ((await res.json()) as { connection: EmailToolConnectionDto | null }).connection : undefined;
  } catch {
    return undefined;
  }
}

export function EmailToolsCard() {
  const t = useTranslations('EmailTools.card');
  const te = useTranslations('EmailTools.errors');
  const confirm = useConfirm();
  const [connection, setConnection] = useState<EmailToolConnectionDto | null | undefined>(undefined);
  const [turn, setTurn] = useState(0);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const reload = useCallback(() => setTurn((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    void loadConnection().then((next) => { if (live) setConnection(next); });
    return () => { live = false; };
  }, [turn]);

  const errorText = (code: unknown) => (EMAIL_TOOL_ERROR_CODES as readonly unknown[]).includes(code) ? te(code as (typeof EMAIL_TOOL_ERROR_CODES)[number]) : te('generic');
  /** One change; the answer's body, or null after showing what went wrong. */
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

  if (connection === undefined) return null;
  const invalid = connection?.status === 'key_invalid';

  const connect = async () => {
    const key = apiKey.trim();
    const answer = await send(`${BASE}/mailchimp`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ apiKey: key }) });
    setApiKey('');
    if (!answer) return;
    toast.success(t('connectedToast'));
    reload();
  };
  const disconnect = async () => {
    if (!(await confirm({ title: t('disconnectTitle'), body: t('disconnectText'), confirmLabel: t('disconnect'), destructive: true }))) return;
    if (!(await send(`${BASE}/mailchimp`, { method: 'DELETE' }))) return;
    toast.success(t('disconnectedToast'));
    reload();
  };

  return (
    <SettingsGroup
      title={<><Mail className="size-4" aria-hidden="true" /> Mailchimp
        {connection && !invalid && <Badge variant="secondary">{t('connected')}</Badge>}
        {invalid && <Badge variant="outline">{t('attention')}</Badge>}</>}
      footer={t('description')}
      more={[{ label: t('disconnect'), icon: Unplug, destructive: true, disabled: busy, hidden: !connection, onSelect: () => void disconnect() }]}
    >
      {connection && (
        <GroupedListRow title={t('connectedAs', { account: connection.external_label })}
          subtitle={invalid ? <span className="text-destructive">{t('keyInvalid')}</span> : connection.last_error_code === 'list_missing' ? t('listMissing') : undefined} />
      )}
      {(!connection || invalid) && (
        <>
          <SettingsBlock className="space-y-1 text-xs text-muted-foreground"><p>{t('where')}</p></SettingsBlock>
          <SettingsRow label={t('apiKey')} htmlFor="email-tools-api-key">
            <Input id="email-tools-api-key" type="password" value={apiKey} autoComplete="new-password" spellCheck={false} autoCapitalize="none"
              maxLength={200} disabled={busy} onChange={(e) => setApiKey(e.target.value)} />
          </SettingsRow>
          <SettingsBlock className="flex justify-end">
            <Button type="button" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !apiKey.trim()} onClick={() => void connect()}>
              {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <KeyRound className="size-3.5" aria-hidden="true" />}
              {connection ? t('replace') : t('connect')}
            </Button>
          </SettingsBlock>
        </>
      )}
      {connection && !invalid && <ListPicker connection={connection} send={send} onChanged={reload} />}
      {connection && <RecentPushes turn={turn} />}
    </SettingsGroup>
  );
}

function ListPicker({ connection, send, onChanged }: {
  connection: EmailToolConnectionDto; send: (path: string, init: RequestInit) => Promise<Record<string, unknown> | null>; onChanged: () => void;
}) {
  const t = useTranslations('EmailTools.card');
  const [lists, setLists] = useState<MailchimpList[] | null>(null);
  useEffect(() => {
    let live = true;
    void authFetch(`${BASE}/mailchimp/lists`, { cache: 'no-store' })
      .then(async (r) => (r.ok ? ((await r.json()) as { lists: MailchimpList[] }).lists : []))
      .catch(() => [])
      .then((next) => { if (live) setLists(next); });
    return () => { live = false; };
  }, [connection.connected_at]);
  const options = lists ?? [];
  const value = connection.list_id ?? '';
  const choose = async (listId: string) => {
    if (!listId || listId === connection.list_id) return;
    if (await send(`${BASE}/mailchimp`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ listId }) })) onChanged();
  };
  return (
    <SettingsRow label={t('list')} hint={t('listHint')} htmlFor="email-tools-list">
      <Select value={value} onValueChange={(v) => void choose(v ?? '')}>
        <SelectTrigger id="email-tools-list" aria-label={t('list')} className="bg-muted">
          <SelectValue placeholder={lists === null ? t('loading') : t('choose')}>
            {(v: string) => (v ? options.find((o) => o.id === v)?.name ?? connection.list_name ?? v : t('choose'))}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}
          {value && !options.some((o) => o.id === value) && <SelectItem value={value}>{connection.list_name ?? value}</SelectItem>}
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}

function RecentPushes({ turn }: { turn: number }) {
  const t = useTranslations('EmailTools.card');
  const tr = useTranslations('EmailTools.reasons');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const [pushes, setPushes] = useState<EmailToolPushDto[] | null>(null);
  useEffect(() => {
    let live = true;
    void authFetch(`${BASE}/pushes`, { cache: 'no-store' })
      .then(async (r) => (r.ok ? ((await r.json()) as { pushes: EmailToolPushDto[] }).pushes : []))
      .catch(() => [])
      .then((next) => { if (live) setPushes(next); });
    return () => { live = false; };
  }, [turn]);
  if (!pushes) return null;
  return (
    <SettingsRow label={t('recent')}>
      {pushes.length === 0 ? <p className="text-xs text-muted-foreground">{t('noPushes')}</p> : (
        <table className="w-full text-xs">
          <thead className="text-left text-muted-foreground">
            <tr><th className="py-1 font-medium">{t('when')}</th><th className="py-1 font-medium">{t('source')}</th><th className="py-1 font-medium">{t('status')}</th></tr>
          </thead>
          <tbody>
            {pushes.map((p) => (
              <tr key={p.id} className="border-t border-border/60">
                <td className="py-1.5 pe-2">{formatDate(p.created_at, { style: 'datetime', locale, timeZone })}</td>
                <td className="py-1.5 pe-2">{t(`sources.${p.source}`)}</td>
                <td className="py-1.5">
                  {t(`statuses.${p.status}`)}
                  {p.code && (EMAIL_TOOL_PUSH_CODES as readonly string[]).includes(p.code)
                    && <span className="block text-muted-foreground">{tr(p.code as (typeof EMAIL_TOOL_PUSH_CODES)[number])}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </SettingsRow>
  );
}
