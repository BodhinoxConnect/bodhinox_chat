'use client';

// Settings > Integrations > IndiaMART (ie-g). Hidden until the GET answers 200 (404 while INDIAMART_ENABLED is off, 403 for a member who
// is not an admin). An admin pastes the Pull API key (never shown again: the field starts empty and is cleared after saving), sets the
// auto-reply with its consent confirmation, reads the newest enquiries and disconnects.
import { useEffect, useState } from 'react';
import { KeyRound, Loader2, Store, Unplug } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { formatDate } from '@/lib/format/date';
import {
  INDIAMART_ERROR_CODES, INDIAMART_FOLLOWUP_REASONS, INDIAMART_PULL_ERROR_CODES, INDIAMART_QUERY_TYPES, INDIAMART_TEMPLATE_FIELDS,
} from '@/lib/integrations/indiamart/config';
import type { IndiamartRecentLeadDto, IndiamartRuleDto, IndiamartSettings } from '@/lib/integrations/indiamart/connection';
import { NumberSelect } from '../numbers/number-select';
import { useWhatsAppNumbers } from '../numbers/use-whatsapp-numbers';
import { SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';
import { UnlinkedEnquiries } from './indiamart-unlinked';

const BASE = '/api/integrations/indiamart';
const JSON_HEADERS = { 'Content-Type': 'application/json' };
/** The code when it is one we have a text for. */
const known = <T extends string>(codes: readonly T[], code: unknown): T | null => (codes as readonly unknown[]).includes(code) ? code as T : null;

/** The settings, or undefined while the card is hidden (switched off, not an admin, or no answer). */
export async function loadIndiamartSettings(): Promise<IndiamartSettings | undefined> {
  try {
    const res = await authFetch(BASE, { cache: 'no-store' });
    return res.ok ? (await res.json()) as IndiamartSettings : undefined;
  } catch {
    return undefined;
  }
}

export type IndiamartChange = { ok: true; settings: IndiamartSettings } | { ok: false; code: unknown };
/** One change; the new settings, or the refusal's code (null when there was no answer). */
export async function sendIndiamartChange(path: '' | '/auto-reply', method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<IndiamartChange> {
  try {
    const res = await authFetch(`${BASE}${path}`, { method, ...(body === undefined ? {} : { headers: JSON_HEADERS, body: JSON.stringify(body) }) });
    const json = (await res.json().catch(() => ({}))) as IndiamartSettings & { code?: unknown };
    return res.ok ? { ok: true, settings: json } : { ok: false, code: json.code ?? null };
  } catch {
    return { ok: false, code: null };
  }
}

/** What stays in the key field: nothing once the key was stored; a refused key stays to be corrected. */
export const keyAfter = (result: IndiamartChange, key: string): string => (result.ok ? '' : key);

export function IndiamartCard() {
  const t = useTranslations('Indiamart.card');
  const te = useTranslations('Indiamart.errors');
  const confirm = useConfirm();
  const [settings, setSettings] = useState<IndiamartSettings | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void loadIndiamartSettings().then((next) => { if (live) setSettings(next); });
    return () => { live = false; };
  }, []);

  const change = async (done: string, ...args: Parameters<typeof sendIndiamartChange>): Promise<IndiamartChange> => {
    setBusy(true);
    const result = await sendIndiamartChange(...args);
    setBusy(false);
    if (result.ok) toast.success(done);
    else toast.error(te(known(INDIAMART_ERROR_CODES, result.code) ?? 'generic'));
    return result;
  };
  const connect = async (apiKey: string) => {
    const result = await change(t('connectedToast'), '', 'POST', { apiKey: apiKey.trim() });
    if (result.ok) setSettings(result.settings);
    return result;
  };
  const save = async (rule: RuleChange) => {
    const result = await change(t('savedToast'), '/auto-reply', 'PUT', rule);
    if (result.ok) setSettings(result.settings);
  };
  const disconnect = async () => {
    if (!(await confirm({ title: t('disconnectTitle'), body: t('disconnectText'), confirmLabel: t('disconnect'), destructive: true }))) return;
    const result = await change(t('disconnectedToast'), '', 'DELETE');
    if (result.ok) setSettings(await loadIndiamartSettings());
  };

  return settings ? <IndiamartCardView settings={settings} busy={busy} onConnect={connect} onSave={save} onDisconnect={() => void disconnect()} /> : null;
}

export function IndiamartCardView({ settings, busy, onConnect, onSave, onDisconnect }: {
  settings: IndiamartSettings; busy: boolean; onConnect: (apiKey: string) => Promise<IndiamartChange>;
  onSave: (rule: RuleChange) => Promise<void>; onDisconnect: () => void;
}) {
  const t = useTranslations('Indiamart.card');
  const tp = useTranslations('Indiamart.pullErrors');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const { connection } = settings;
  const refused = connection?.status === 'key_invalid';
  const when = (iso: string | null) => (iso ? formatDate(iso, { style: 'datetime', locale, timeZone }) : t('never'));
  const problem = known(INDIAMART_PULL_ERROR_CODES, connection?.lastErrorCode);
  return (
    <SettingsGroup
      title={<><Store className="size-4" aria-hidden="true" /> IndiaMART
        {connection && !refused && <Badge variant="secondary">{t('active')}</Badge>}
        {refused && <Badge variant="outline">{t('keyRefused')}</Badge>}</>}
      footer={t('description')}
      more={[{ label: t('disconnect'), icon: Unplug, destructive: true, disabled: busy, hidden: !connection, onSelect: onDisconnect }]}
    >
      {connection && (
        <GroupedListRow title={t('keyEnding', { last4: connection.keyLast4 })}
          subtitle={<>
            <span className="block">{t('lastCheck', { when: when(connection.lastPullAt) })}</span>
            <span className="block">{t('lastLead', { when: when(connection.lastLeadAt) })}</span>
            {problem && <span className="block text-destructive">{tp(problem)}</span>}
          </>} />
      )}
      {(!connection || refused) && <KeyForm reconnect={refused} busy={busy} onConnect={onConnect} />}
      {/* The key: after a save the fields show what was stored. */}
      {connection && <AutoReply key={`${connection.connectedAt}|${JSON.stringify(settings.rule)}`} settings={settings} busy={busy} onSave={onSave} />}
      {(connection || settings.recent.length > 0) && <RecentEnquiries leads={settings.recent} when={when} />}
      <UnlinkedEnquiries when={when} />
    </SettingsGroup>
  );
}

function KeyForm({ reconnect, busy, onConnect }: { reconnect: boolean; busy: boolean; onConnect: (apiKey: string) => Promise<IndiamartChange> }) {
  const t = useTranslations('Indiamart.card');
  const [apiKey, setApiKey] = useState('');
  return (
    <>
      <SettingsBlock className="space-y-1 text-xs text-muted-foreground">
        {reconnect && <p className="text-destructive">{t('reconnectHint')}</p>}
        <p>{t('where')}</p>
        <p>{t('onlyHere')}</p>
      </SettingsBlock>
      <SettingsRow label={t('apiKey')} htmlFor="indiamart-api-key">
        <Input id="indiamart-api-key" type="password" value={apiKey} autoComplete="new-password" spellCheck={false} autoCapitalize="none"
          maxLength={200} disabled={busy} onChange={(e) => setApiKey(e.target.value)} />
      </SettingsRow>
      <SettingsBlock className="flex justify-end">
        <Button type="button" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !apiKey.trim()}
          onClick={() => void onConnect(apiKey).then((result) => setApiKey(keyAfter(result, apiKey)))}>
          {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <KeyRound className="size-3.5" aria-hidden="true" />}
          {reconnect ? t('replace') : t('connect')}
        </Button>
      </SettingsBlock>
    </>
  );
}

// ---------------------------------------------------------------- auto-reply

export interface RuleDraft {
  enabled: boolean;
  /** `${name}|${language}`, or ''. */
  templateKey: string;
  whatsappConfigId: string | null;
  variableMap: Record<string, string>;
  consentConfirmed: boolean;
}
export interface RuleChange extends Omit<RuleDraft, 'templateKey'> { templateName: string; templateLanguage: string | null }

const keyOf = (name: string, language: string | null) => `${name}|${language ?? ''}`;
const indexes = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1));

export const toRuleDraft = (rule: IndiamartRuleDto | null): RuleDraft => ({
  enabled: rule?.enabled ?? false,
  templateKey: rule ? keyOf(rule.templateName, rule.templateLanguage) : '',
  whatsappConfigId: rule?.whatsappConfigId ?? null,
  variableMap: rule?.variableMap ?? {},
  consentConfirmed: !!rule?.consentConfirmedAt,
});

function AutoReply({ settings, busy, onSave }: { settings: IndiamartSettings; busy: boolean; onSave: (rule: RuleChange) => Promise<void> }) {
  const [draft, setDraft] = useState(() => toRuleDraft(settings.rule));
  return <AutoReplyFields draft={draft} settings={settings} busy={busy} onSave={onSave} onChange={(change) => setDraft((prev) => ({ ...prev, ...change }))} />;
}

// shortcut: same fields as components/ads/lead-followup-dialog.tsx with IndiaMART's own texts; merge the two once both are live
export function AutoReplyFields({ draft, settings, busy, onChange, onSave }: {
  draft: RuleDraft; settings: Pick<IndiamartSettings, 'templates' | 'rule'>; busy: boolean;
  onChange: (change: Partial<RuleDraft>) => void; onSave: (rule: RuleChange) => Promise<void>;
}) {
  const t = useTranslations('Indiamart.card');
  const tf = useTranslations('Indiamart.fields');
  const { numbers } = useWhatsAppNumbers();
  const { templates, rule } = settings;
  // The same template can be stored for several WhatsApp Business accounts; it is one choice here.
  const options = [...new Set([...(draft.templateKey ? [draft.templateKey] : []), ...templates.map((tpl) => keyOf(tpl.name, tpl.language))])];
  const count = templates.find((tpl) => keyOf(tpl.name, tpl.language) === draft.templateKey)?.variable_count ?? 0;
  // Switching off or withdrawing the confirmation can always be saved, even when the template changed since.
  const stops = (!!rule?.enabled && !draft.enabled) || (!!rule?.consentConfirmedAt && !draft.consentConfirmed);
  const ready = !!draft.templateKey && (stops || indexes(count).every((n) => draft.variableMap[n]));
  const save = () => {
    const [templateName, templateLanguage] = draft.templateKey.split('|');
    void onSave({
      enabled: draft.enabled, templateName, templateLanguage: templateLanguage || null, whatsappConfigId: draft.whatsappConfigId,
      variableMap: Object.fromEntries(indexes(count).filter((n) => draft.variableMap[n]).map((n) => [n, draft.variableMap[n]])), consentConfirmed: draft.consentConfirmed,
    });
  };
  return (
    <SettingsBlock className="space-y-4">
      <div>
        <p className="text-sm font-medium text-foreground">{t('autoReply')}</p>
        <p className="text-xs text-muted-foreground">{t('autoReplyHint')}</p>
      </div>
      {templates.length === 0 && <p className="text-sm text-muted-foreground">{t('noTemplates')}</p>}
      <div className="space-y-1.5">
        <Label>{t('template')}</Label>
        <OptionSelect aria-label={t('template')} className="w-full" value={draft.templateKey} disabled={busy}
          onValueChange={(templateKey) => onChange({ templateKey, variableMap: {} })}
          options={[{ value: '', label: t('chooseTemplate') }, ...options.map((key) => ({ value: key, label: key.split('|').filter(Boolean).join(' · ') }))]} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="indiamart-number">{t('number')}</Label>
        <NumberSelect id="indiamart-number" numbers={numbers} value={draft.whatsappConfigId} disabled={busy}
          emptyLabel={t('defaultNumber')} onChange={(whatsappConfigId) => onChange({ whatsappConfigId })} />
      </div>
      {count > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-medium text-foreground">{t('variables')}</p>
          {indexes(count).map((n) => (
            <div key={n} className="flex items-center gap-2 text-sm">
              <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{`{{${n}}}`}</span>
              <OptionSelect aria-label={`{{${n}}}`} className="w-full" value={draft.variableMap[n] ?? ''} disabled={busy}
                onValueChange={(field) => onChange({ variableMap: { ...draft.variableMap, [n]: field } })}
                options={[{ value: '', label: t('chooseField') }, ...INDIAMART_TEMPLATE_FIELDS.map((f) => ({ value: f as string, label: tf(f) }))]} />
            </div>
          ))}
          <p className="text-xs text-muted-foreground">{t('emptyValueHint')}</p>
        </div>
      )}
      <label className="flex items-start gap-2 text-sm text-foreground">
        <Checkbox className="mt-0.5" checked={draft.consentConfirmed} disabled={busy} data-testid="indiamart-consent"
          onCheckedChange={(checked) => onChange(checked === true ? { consentConfirmed: true } : { consentConfirmed: false, enabled: false })} />
        <span>{t('consent')}</span>
      </label>
      <div className="flex min-h-11 items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{t('enable')}</p>
          <p className="text-xs text-muted-foreground">{t('enableHint')}</p>
        </div>
        <Switch checked={draft.enabled} disabled={busy || !draft.consentConfirmed} aria-label={t('enable')} data-testid="indiamart-enable"
          onCheckedChange={(checked) => onChange({ enabled: checked === true })} />
      </div>
      <div className="flex justify-end">
        <Button type="button" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !ready} onClick={save}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t('save')}
        </Button>
      </div>
    </SettingsBlock>
  );
}

// ---------------------------------------------------------------- recent enquiries

function RecentEnquiries({ leads, when }: { leads: IndiamartRecentLeadDto[]; when: (iso: string | null) => string }) {
  const t = useTranslations('Indiamart.card');
  const tq = useTranslations('Indiamart.queryTypes');
  const ts = useTranslations('Indiamart.followup.status');
  const tr = useTranslations('Indiamart.followup.reason');
  return (
    <SettingsBlock className="space-y-2">
      <p className="text-sm font-medium text-foreground">{t('recent')}</p>
      {leads.length === 0 ? <p className="text-xs text-muted-foreground">{t('noEnquiries')}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>{(['when', 'type', 'buyer', 'product', 'reply'] as const).map((head) => <th key={head} className="py-1 pe-2 font-medium">{t(head)}</th>)}</tr>
            </thead>
            <tbody>
              {leads.map((lead) => {
                const reason = known(INDIAMART_FOLLOWUP_REASONS, lead.followupReason);
                return (
                  <tr key={lead.id} className="border-t border-border/60 align-top">
                    <td className="whitespace-nowrap py-1.5 pe-2">{lead.queryTime ? when(lead.queryTime) : t('unknown')}</td>
                    <td className="py-1.5 pe-2">{tq(known(INDIAMART_QUERY_TYPES, lead.queryType) ?? 'other')}</td>
                    <td className="py-1.5 pe-2">{lead.senderName ?? t('unknown')}</td>
                    <td className="py-1.5 pe-2">{lead.productName ?? t('unknown')}</td>
                    <td className="py-1.5">
                      {lead.followupStatus ? ts(lead.followupStatus) : t('noReply')}
                      {reason && <span className="block text-muted-foreground">{tr(reason)}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </SettingsBlock>
  );
}
