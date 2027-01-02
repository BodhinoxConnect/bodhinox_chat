'use client';

// Settings > Integrations > CleverTap (backlog 276). Hidden until the GET answers 200 (404 while CLEVERTAP_ENABLED is off, 403 for a member
// who is not an admin). An admin connects a project (the passcode is tested first and never shown again), chooses what goes out, sends every
// contact once, and gets the webhook address. The webhook secret lives in this screen only, after it was made, until Done or leaving.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, KeyRound, Loader2, RefreshCw, Send, Unplug } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { FeatureLocked } from '@/components/billing/feature-locked';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { planAllows, usePlan } from '@/lib/billing/client';
import { formatDate } from '@/lib/format/date';
import {
  CLEVERTAP_ERROR_CODES, CLEVERTAP_EVENTS, CLEVERTAP_FIELDS, CLEVERTAP_RECEIPT_REASONS, CLEVERTAP_REGIONS, HOOK_SECRET_HEADER,
  type ClevertapEvent, type ClevertapField, type ClevertapReceiptReason, type ClevertapRegion,
} from '@/lib/integrations/clevertap/config';
import type { ClevertapConnectionDto, ClevertapReceiptDto, ClevertapSettings } from '@/lib/integrations/clevertap/connection';
import { SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';

const BASE = '/api/integrations/clevertap';
/** The region's country (docs/integrations/clevertap.md); its name comes from the browser, in the member's language. */
const REGION_COUNTRY: Record<ClevertapRegion, string> = { in1: 'IN', sg1: 'SG', us1: 'US', aps3: 'ID', mec1: 'AE', eu1: 'EU' };
/** What the worker notes after a failed call (push.ts). */
const PROBLEMS = ['key_invalid', 'refused', 'busy', 'unreachable'] as const;
/** Reasons with their own words here; the others read as they do for incoming webhook links. */
const OWN_REASONS = ['contact_unknown', 'tag_unknown', 'flow_unavailable', 'switched_off', 'internal_error'] as const;
/** The code when it is one we have a text for. */
const known = <T extends string>(codes: readonly T[], code: unknown): T | null => (codes as readonly unknown[]).includes(code) ? code as T : null;

/** The settings, or undefined while the card is hidden (switched off, not an admin, or no answer). */
export async function loadClevertapSettings(): Promise<ClevertapSettings | undefined> {
  try {
    const res = await authFetch(BASE, { cache: 'no-store' });
    return res.ok ? (await res.json()) as ClevertapSettings : undefined;
  } catch {
    return undefined;
  }
}

export type ClevertapAnswer = { ok: true; settings?: ClevertapSettings; secret?: string | null } | { ok: false; code: unknown };
/** One change; the answer, or the refusal's code (null when there was no answer). */
export async function sendClevertapChange(path: '' | '/secret' | '/send-all', method: 'POST' | 'PATCH' | 'DELETE', body?: unknown): Promise<ClevertapAnswer> {
  try {
    const res = await authFetch(`${BASE}${path}`, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const json = (await res.json().catch(() => ({}))) as { settings?: ClevertapSettings; secret?: string | null; code?: unknown };
    return res.ok ? { ok: true, settings: json.settings, secret: json.secret } : { ok: false, code: res.status === 403 ? 'forbidden' : json.code ?? null };
  } catch {
    return { ok: false, code: null };
  }
}

export interface ClevertapChoices { fields: ClevertapField[]; events: ClevertapEvent[]; take_opt_outs: boolean }
export interface ClevertapAuthDraft { region: string; projectId: string; passcode: string }

export function ClevertapCard() {
  const t = useTranslations('Clevertap.card');
  const te = useTranslations('Clevertap.errors');
  const confirm = useConfirm();
  const plan = usePlan();
  const [settings, setSettings] = useState<ClevertapSettings | undefined>(undefined);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void loadClevertapSettings().then((next) => { if (live) setSettings(next); });
    return () => { live = false; };
  }, []);

  const change = async (done: string, ...args: Parameters<typeof sendClevertapChange>): Promise<ClevertapAnswer> => {
    setBusy(true);
    const answer = await sendClevertapChange(...args);
    setBusy(false);
    if (answer.ok) {
      toast.success(done);
      if (answer.settings) setSettings(answer.settings);
      // No secret in the answer: the stored one is still the right one.
      if (answer.secret) setSecret(answer.secret);
    } else toast.error(te(known([...CLEVERTAP_ERROR_CODES, 'forbidden'], answer.code) ?? 'generic'));
    return answer;
  };
  const save = async (choices: ClevertapChoices) => {
    if (choices.take_opt_outs && !settings?.connection?.take_opt_outs
      && !(await confirm({ title: t('optOutTitle'), body: t('optOutWarning'), confirmLabel: t('optOutConfirm'), destructive: true }))) return;
    await change(t('savedToast'), '', 'PATCH', choices);
  };
  const sendAll = async () => {
    if (await confirm({ title: t('sendAllTitle'), body: t('sendAllText'), confirmLabel: t('sendAll'), focusCancel: true })) await change(t('sendAllToast'), '/send-all', 'POST');
  };
  const renew = async () => {
    if (await confirm({ title: t('renewTitle'), body: t('renewText'), confirmLabel: t('renew'), destructive: true })) await change(t('renewedToast'), '/secret', 'POST');
  };
  const disconnect = async () => {
    // Asked again: the number of waiting delete requests must be the present one.
    setBusy(true);
    const now = await loadClevertapSettings();
    setBusy(false);
    if (!now) return void toast.error(te('generic'));
    setSettings(now);
    if (now.connection && !(await confirm({ title: t('disconnectTitle'), body: <DisconnectText connection={now.connection} />, confirmLabel: t('disconnect'), destructive: true }))) return;
    if (!(await change(t('disconnectedToast'), '', 'DELETE')).ok) return;
    setSettings({ connection: null, receipts: [] });
    setSecret(null);
  };

  return settings ? (
    <ClevertapCardView settings={settings} secret={secret} busy={busy} webhookAllowed={planAllows(plan, 'api_access')}
      onConnect={(auth) => change(t('connectedToast'), '', 'POST', auth).then((answer) => answer.ok)} onSave={save} onSendAll={() => void sendAll()}
      onRenew={() => void renew()} onSecretDone={() => setSecret(null)} onDisconnect={() => void disconnect()} />
  ) : null;
}

/** What goes with the connection, and what saves the delete requests that were not accepted yet: a passcode that may delete, else waiting. */
export function DisconnectText({ connection }: { connection: Pick<ClevertapConnectionDto, 'status' | 'deletions' | 'deletions_refused'> }) {
  const t = useTranslations('Clevertap.card');
  const needPasscode = connection.status === 'key_invalid' ? connection.deletions : connection.deletions_refused;
  return (
    <>
      <p>{t('disconnectText')}</p>
      {connection.deletions > 0 && <p className="mt-2 font-medium text-foreground">{t('disconnectDrops', { count: connection.deletions })}</p>}
      {connection.deletions > 0 && <p className="mt-2">{t(needPasscode > 0 ? 'disconnectPasscode' : 'disconnectWait')}</p>}
    </>
  );
}

export function ClevertapCardView({ settings, secret, busy, webhookAllowed, onConnect, onSave, onSendAll, onRenew, onSecretDone, onDisconnect }: {
  settings: ClevertapSettings; secret: string | null; busy: boolean;
  /** The plan has the feature a webhook call needs (api_access). */
  webhookAllowed: boolean;
  onConnect: (auth: ClevertapAuthDraft) => Promise<boolean>; onSave: (choices: ClevertapChoices) => Promise<void>;
  onSendAll: () => void; onRenew: () => void; onSecretDone: () => void; onDisconnect: () => void;
}) {
  const t = useTranslations('Clevertap.card');
  const tp = useTranslations('Clevertap.problems');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const [again, setAgain] = useState(false);
  const { connection: c, receipts } = settings;
  const refused = c?.status === 'key_invalid';
  const when = (iso: string | null) => (iso ? formatDate(iso, { style: 'datetime', locale, timeZone }) : t('never'));
  const problem = refused ? 'key_invalid' : known(PROBLEMS, c?.last_error_code);
  const connect = async (auth: ClevertapAuthDraft) => {
    const ok = await onConnect(auth);
    if (ok) setAgain(false);
    return ok;
  };
  return (
    <>
      <SettingsGroup
        title={<>CleverTap
          {c && !refused && <Badge variant="secondary">{t('connected')}</Badge>}
          {refused && <Badge variant="outline">{t('attention')}</Badge>}</>}
        footer={`${t('description')} ${t('secondProfile')}`}
        more={[
          { label: t('again'), icon: KeyRound, disabled: busy, hidden: !c || refused || again, onSelect: () => setAgain(true) },
          { label: t('disconnect'), icon: Unplug, destructive: true, disabled: busy, hidden: !c, onSelect: onDisconnect },
        ]}
      >
        {c && (
          <GroupedListRow title={t('project', { id: c.project_id, region: c.region })}
            subtitle={<>
              {problem && <span className="block text-destructive">{tp(problem)}</span>}
              <span className="block">{t('lastSent', { when: when(c.last_pushed_at) })}</span>
              {c.waiting > 0 && <span className="block">{t('waiting', { count: c.waiting })}</span>}
              {c.unclear > 0 && <span className="block">{t('unclear', { count: c.unclear })}</span>}
              {c.refused_count > 0 && <span className="block">{t('refusedCount', { count: c.refused_count })}</span>}
              {c.deletions > c.deletions_refused && <span className="block">{t('deletions', { count: c.deletions - c.deletions_refused })}</span>}
              {c.deletions_refused > 0 && <span className="block text-destructive">{t('deletionsRefused', { count: c.deletions_refused })}</span>}
            </>} />
        )}
        {(!c || refused || again) && <AuthForm stored={c} busy={busy} onConnect={connect} onCancel={again && !refused ? () => setAgain(false) : undefined} />}
      </SettingsGroup>
      {c && (
        <>
          {/* The key: after a save the boxes show what was stored. */}
          <Outgoing key={`${c.project_id}|${c.fields}|${c.events}`} connection={c} busy={busy} when={when} onSave={onSave} onSendAll={onSendAll} />
          {!webhookAllowed && (
            <div className="space-y-1.5">
              <FeatureLocked feature="api_access" notice />
              <p className="px-4 text-footnote text-muted-foreground">{t('planNote')}</p>
            </div>
          )}
          <Incoming connection={c} receipts={receipts} secret={secret} busy={busy} when={when} onSave={onSave} onRenew={onRenew} onSecretDone={onSecretDone} />
        </>
      )}
    </>
  );
}

function AuthForm({ stored, busy, onConnect, onCancel }: {
  /** The project to keep: another one is connected after disconnecting, where the question is asked. */
  stored: ClevertapConnectionDto | null; busy: boolean; onConnect: (auth: ClevertapAuthDraft) => Promise<boolean>; onCancel?: () => void;
}) {
  const t = useTranslations('Clevertap.card');
  const locale = useLocale();
  const [region, setRegion] = useState<string>('');
  const [projectId, setProjectId] = useState('');
  const [passcode, setPasscode] = useState('');
  const auth: ClevertapAuthDraft = { region: stored?.region ?? region, projectId: (stored?.project_id ?? projectId).trim(), passcode: passcode.trim() };
  const ready = !busy && !!auth.region && !!auth.projectId && !!auth.passcode;
  const country = new Intl.DisplayNames([locale], { type: 'region' });
  return (
    <form onSubmit={(event) => { event.preventDefault(); if (ready) void onConnect(auth).then((ok) => { if (ok) setPasscode(''); }); }}>
      <SettingsBlock className="text-xs text-muted-foreground"><p>{t('where')}</p></SettingsBlock>
      {!stored && (
        <>
          <SettingsRow label={t('region')}>
            <OptionSelect aria-label={t('region')} className="w-full" value={region} disabled={busy} onValueChange={setRegion}
              options={[{ value: '', label: t('chooseRegion') }, ...CLEVERTAP_REGIONS.map((id) => ({ value: id as string, label: `${country.of(REGION_COUNTRY[id])} (${id})` }))]} />
          </SettingsRow>
          <SettingsRow label={t('projectId')} htmlFor="clevertap-project-id">
            <Input id="clevertap-project-id" value={projectId} autoComplete="off" spellCheck={false} autoCapitalize="none" maxLength={40} disabled={busy}
              onChange={(e) => setProjectId(e.target.value)} />
          </SettingsRow>
        </>
      )}
      <SettingsRow label={t('passcode')} htmlFor="clevertap-passcode">
        <Input id="clevertap-passcode" type="password" value={passcode} autoComplete="new-password" spellCheck={false} autoCapitalize="none" maxLength={200}
          disabled={busy} onChange={(e) => setPasscode(e.target.value)} />
      </SettingsRow>
      <SettingsBlock className="flex flex-wrap justify-end gap-2">
        {onCancel && <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={onCancel}>{t('cancel')}</Button>}
        <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={!ready}>
          {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <KeyRound className="size-3.5" aria-hidden="true" />}
          {t('connect')}
        </Button>
      </SettingsBlock>
    </form>
  );
}

// ---------------------------------------------------------------- what goes out

function Outgoing({ connection: c, busy, when, onSave, onSendAll }: {
  connection: ClevertapConnectionDto; busy: boolean; when: (iso: string | null) => string; onSave: (choices: ClevertapChoices) => Promise<void>; onSendAll: () => void;
}) {
  const t = useTranslations('Clevertap.card');
  const [fields, setFields] = useState(c.fields);
  const [events, setEvents] = useState(c.events);
  const changed = `${CLEVERTAP_FIELDS.filter((f) => fields.includes(f))}|${CLEVERTAP_EVENTS.filter((e) => events.includes(e))}`
    !== `${CLEVERTAP_FIELDS.filter((f) => c.fields.includes(f))}|${CLEVERTAP_EVENTS.filter((e) => c.events.includes(e))}`;
  return (
    <SettingsGroup title={t('outTitle')}>
      <SettingsBlock className="space-y-4">
        <Boxes title={t('fieldsTitle')} all={CLEVERTAP_FIELDS} chosen={fields} disabled={busy} label={(f) => t(`fields.${f}`)} onChange={setFields} />
        <Boxes title={t('eventsTitle')} all={CLEVERTAP_EVENTS} chosen={events} disabled={busy} label={(e) => t(`events.${e}`)} onChange={setEvents} />
        <p className="text-xs text-muted-foreground">{t('outHint')}</p>
        <div className="flex justify-end">
          <Button type="button" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !changed} onClick={() => void onSave({ fields, events, take_opt_outs: c.take_opt_outs })}>
            {t('save')}
          </Button>
        </div>
      </SettingsBlock>
      <SettingsBlock className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-[1_1_12rem]">
          <p className="text-sm font-medium text-foreground">{t('sendAll')}</p>
          <p className="text-xs text-muted-foreground">{c.backfill_running ? t('sendAllRunning') : t('sendAllLast', { when: when(c.backfilled_at) })}</p>
        </div>
        <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || c.backfill_running || c.status !== 'active'} onClick={onSendAll}>
          {c.backfill_running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Send className="size-3.5" aria-hidden="true" />}
          {t('sendAll')}
        </Button>
      </SettingsBlock>
    </SettingsGroup>
  );
}

function Boxes<T extends string>({ title, all, chosen, disabled, label, onChange }: {
  title: string; all: readonly T[]; chosen: T[]; disabled: boolean; label: (id: T) => string; onChange: (next: T[]) => void;
}) {
  return (
    <fieldset>
      <legend className="text-sm font-medium text-foreground">{title}</legend>
      <div className="mt-1 grid gap-x-4 sm:grid-cols-2">
        {all.map((id) => (
          <label key={id} className="flex min-h-11 items-center gap-2 text-sm text-foreground sm:min-h-8">
            <Checkbox checked={chosen.includes(id)} disabled={disabled} onCheckedChange={(on) => onChange(on === true ? [...chosen, id] : chosen.filter((v) => v !== id))} />
            <span className="min-w-0">{label(id)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

// ---------------------------------------------------------------- what comes in

function Incoming({ connection: c, receipts, secret, busy, when, onSave, onRenew, onSecretDone }: {
  connection: ClevertapConnectionDto; receipts: ClevertapReceiptDto[]; secret: string | null; busy: boolean; when: (iso: string | null) => string;
  onSave: (choices: ClevertapChoices) => Promise<void>; onRenew: () => void; onSecretDone: () => void;
}) {
  const t = useTranslations('Clevertap.card');
  const th = useTranslations('IncomingHooks');
  // Shown once, and below the fold after connecting: bring it into view.
  const secretRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (secret) secretRef.current?.scrollIntoView({ block: 'center' }); }, [secret]);
  return (
    <SettingsGroup title={t('inTitle')} more={[{ label: t('renew'), icon: RefreshCw, disabled: busy, onSelect: onRenew }]}>
      <SettingsBlock className="space-y-3 text-xs text-muted-foreground">
        <p>{t('inHint')}</p>
        <CopyValue name={t('address')} value={c.webhook_url} />
        <CopyValue name={t('headerName')} value={HOOK_SECRET_HEADER} />
        {secret ? (
          <div ref={secretRef} className="space-y-2" role="status">
            <CopyValue name={t('headerValue')} value={secret} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 flex-[1_1_12rem] font-medium text-foreground">{th('addressOnce')}</p>
              <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={onSecretDone}>{th('done')}</Button>
            </div>
          </div>
        ) : <p><span className="block font-medium text-foreground">{t('headerValue')}</span>{t('secretHidden')}</p>}
      </SettingsBlock>
      <SettingsBlock className="space-y-2 text-xs text-muted-foreground">
        <p className="text-sm font-medium text-foreground">{t('mayTitle')}</p>
        <Key name="bodhinox_tag">{t('mayTag')}</Key>
        <Key name="bodhinox_flow">{t('mayFlow')}</Key>
        <p>{t('mayOnly')}</p>
      </SettingsBlock>
      <SettingsBlock className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p id="clevertap-opt-out" className="text-sm font-medium text-foreground">{t('optOut')}</p>
          <p id="clevertap-opt-out-hint" className="text-xs text-muted-foreground">{t('optOutWarning')}</p>
        </div>
        <Switch checked={c.take_opt_outs} disabled={busy} aria-labelledby="clevertap-opt-out" aria-describedby="clevertap-opt-out-hint"
          onCheckedChange={(on) => void onSave({ fields: c.fields, events: c.events, take_opt_outs: on === true })} />
      </SettingsBlock>
      <RecentCalls receipts={receipts} when={when} />
    </SettingsGroup>
  );
}

const CODE = 'min-w-0 flex-1 break-all rounded bg-muted px-2 py-1 text-xs text-foreground';

function CopyValue({ name, value }: { name: string; value: string }) {
  const t = useTranslations('Clevertap.card');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('copied', { name }));
    } catch {
      toast.error(t('copyFailed', { name }));
    }
  };
  return (
    <div>
      <p className="font-medium text-foreground">{name}</p>
      <div className="mt-1 flex items-center gap-2">
        <code className={CODE}>{value}</code>
        <Button type="button" variant="outline" size="icon" className="size-11 sm:size-8" onClick={() => void copy()} aria-label={t('copy', { name })}>
          <Copy className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

const Key = ({ name, children }: { name: string; children: ReactNode }) => (
  <p><code className="me-1.5 rounded bg-muted px-1.5 py-0.5 text-foreground">{name}</code>{children}</p>
);

function RecentCalls({ receipts, when }: { receipts: ClevertapReceiptDto[]; when: (iso: string | null) => string }) {
  const t = useTranslations('Clevertap.card');
  const tr = useTranslations('Clevertap.reasons');
  const th = useTranslations('IncomingHooks');
  const reasonText = (reason: ClevertapReceiptReason) => {
    const own = known(OWN_REASONS, reason);
    return own ? tr(own) : th(`reasons.${reason as Exclude<ClevertapReceiptReason, (typeof OWN_REASONS)[number]>}`);
  };
  return (
    <SettingsBlock className="space-y-2">
      <p className="text-sm font-medium text-foreground">{t('recent')}</p>
      {receipts.length === 0 ? <p className="text-xs text-muted-foreground">{t('noCalls')}</p> : (
        <table className="w-full text-xs">
          <thead className="text-left text-muted-foreground">
            <tr><th className="py-1 pe-2 font-medium">{t('when')}</th><th className="py-1 font-medium">{t('result')}</th></tr>
          </thead>
          <tbody>
            {receipts.map((r) => {
              const reason = known(CLEVERTAP_RECEIPT_REASONS, r.reason);
              return (
                <tr key={r.id} className="border-t border-border/60 align-top">
                  <td className="py-1.5 pe-2">{when(r.received_at)}</td>
                  <td className="py-1.5">{th(`statuses.${r.status}`)}{reason && <span className="block text-muted-foreground">{reasonText(reason)}</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </SettingsBlock>
  );
}
