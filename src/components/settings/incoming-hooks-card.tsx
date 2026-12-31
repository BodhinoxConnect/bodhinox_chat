'use client';

// IncomingHooksCard: Settings > Integrations > Incoming webhook links (v1.2-d). Another tool posts a lead or an event
// to a link; the link saves the contact and can send a template or start a flow. Admin only (the routes refuse
// everyone else). A link's address holds its secret, so it is shown once, after it is made or renewed. Rendered only
// while NEXT_PUBLIC_INCOMING_HOOKS_ENABLED is "true".

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Copy, FlaskConical, List, Loader2, Pencil, Plus, Power, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { RequireRole } from '@/components/auth/require-role';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import { DEFAULT_HOURLY_CAP, HOOK_ACTIONS, RECEIPTS_PAGE_SIZE, type HookAction } from '@/lib/integrations/incoming-hooks/config';
import type { HookMapping } from '@/lib/integrations/incoming-hooks/mapping';
import type { HookCounts, HookReceipt, HookRow } from '@/lib/integrations/incoming-hooks/store';
import { useFormatter } from '@/lib/format/use-formatter';
import { cn } from '@/lib/utils';
import { templateVariableCount } from './commerce-rules-editor';
import { NumberSelect } from './numbers/number-select';
import { useWhatsAppNumbers } from './numbers/use-whatsapp-numbers';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSheetFooter } from './settings-row';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';

const API = '/api/account/incoming-hooks';
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const SAMPLE = '{\n  "name": "Asha",\n  "phone": "+919876543210",\n  "email": "asha@example.com"\n}';

type Hook = HookRow & { counts_24h?: HookCounts };
interface TemplateOption { name: string; language: string | null; category: string | null; body_text: string | null }
interface NamedOption { id: string; name: string }

interface Draft {
  id: string | null;
  name: string;
  action: HookAction;
  templateKey: string; // `${name}|${language}` or ''
  numberId: string | null;
  flowId: string;
  country: string;
  cap: string;
  phone: string;
  contactName: string;
  email: string;
  dedupe: string;
  consentPath: string;
  consentValues: string;
  variables: Record<string, string>;
  customFields: { field_id: string; path: string }[];
}

interface TestResult {
  phone: string | null; name: string | null; email: string | null; consent: boolean | null;
  variables: string[]; would: HookAction | 'skip'; reason: string | null;
}

const keyOf = (name: string, language: string | null) => `${name}|${language ?? ''}`;

/** A saved link (or nothing, for a new one) as the form's text fields (pure). */
export function toDraft(hook?: Hook): Draft {
  const m: Partial<HookMapping> = hook?.mapping ?? {};
  return {
    id: hook?.id ?? null,
    name: hook?.name ?? '',
    action: hook?.action ?? 'save_contact',
    templateKey: hook?.template_name ? keyOf(hook.template_name, hook.template_language) : '',
    numberId: hook?.whatsapp_config_id ?? null,
    flowId: hook?.flow_id ?? '',
    country: hook?.default_country_code ?? '',
    cap: String(hook?.hourly_cap ?? DEFAULT_HOURLY_CAP),
    phone: m.phone ?? 'phone',
    contactName: m.name ?? (hook ? '' : 'name'),
    email: m.email ?? (hook ? '' : 'email'),
    dedupe: m.dedupe ?? '',
    consentPath: m.consent?.path ?? '',
    consentValues: (m.consent?.truthy ?? []).join(', '),
    variables: m.variables ?? {},
    customFields: m.custom_fields ?? [],
  };
}

/** The form as the settings API takes it; blank optional fields are left out (pure). */
export function toConfig(draft: Draft, variableCount: number): Record<string, unknown> {
  const [templateName, templateLanguage] = draft.templateKey.split('|');
  const text = (key: string, value: string) => (value.trim() ? { [key]: value.trim() } : {});
  const truthy = draft.consentValues.split(',').map((v) => v.trim()).filter(Boolean);
  const variables = Object.fromEntries(Object.entries(draft.variables)
    .filter(([n, path]) => Number(n) <= variableCount && path.trim()).map(([n, path]) => [n, path.trim()]));
  const customFields = draft.customFields.filter((f) => f.field_id && f.path.trim()).map((f) => ({ field_id: f.field_id, path: f.path.trim() }));
  return {
    name: draft.name,
    action: draft.action,
    template_name: draft.action === 'send_template' ? templateName || null : null,
    template_language: draft.action === 'send_template' ? templateLanguage || null : null,
    flow_id: draft.action === 'start_flow' ? draft.flowId || null : null,
    whatsapp_config_id: draft.action === 'save_contact' ? null : draft.numberId,
    default_country_code: draft.country.trim().replace(/^\+/, '') || null,
    hourly_cap: Number(draft.cap),
    mapping: {
      phone: draft.phone.trim(),
      ...text('name', draft.contactName),
      ...text('email', draft.email),
      ...text('dedupe', draft.dedupe),
      ...(draft.consentPath.trim() ? { consent: { path: draft.consentPath.trim(), ...(truthy.length ? { truthy } : {}) } } : {}),
      ...(customFields.length ? { custom_fields: customFields } : {}),
      ...(draft.action === 'send_template' && Object.keys(variables).length ? { variables } : {}),
    },
  };
}

export function IncomingHooksCard() {
  return (
    <RequireRole min="admin">
      <IncomingHooksCardInner />
    </RequireRole>
  );
}

/** The address of a new or renewed link. The server keeps only its hash, so this is the one time it is shown. */
export function HookAddress({ url }: { url: string }) {
  const t = useTranslations('IncomingHooks');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  };
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <code data-testid="incoming-hook-url" className="min-w-0 flex-1 break-all rounded bg-muted px-2 py-1 text-xs">{url}</code>
        <Button variant="outline" size="icon" className="size-11 sm:size-8" onClick={() => void copy()} aria-label={t('copyAddress')}>
          <Copy className="h-3.5 w-3.5" />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t('addressOnce')}</p>
    </div>
  );
}

const STATUS_VARIANT = { received: 'secondary', done: 'default', skipped: 'outline', failed: 'destructive', needs_review: 'destructive' } as const;

/** What happened to each post: status, reason in plain words, time and a link to the contact. */
export function HookReceiptRows({ receipts }: { receipts: HookReceipt[] }) {
  const t = useTranslations('IncomingHooks');
  const format = useFormatter();
  if (!receipts.length) return <p className="text-sm text-muted-foreground">{t('noReceipts')}</p>;
  return (
    <ul className="overflow-hidden rounded-group border border-separator bg-grouped-surface">
      {receipts.map((r) => (
        <li key={r.id} className={cn(SETTINGS_ROW_HAIRLINE, 'space-y-1 px-4 py-3')}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge variant={STATUS_VARIANT[r.status]}>{t(`statuses.${r.status}`)}</Badge>
            <time dateTime={r.received_at} className="text-xs text-muted-foreground">
              {format.dateTime(new Date(r.received_at), { dateStyle: 'medium', timeStyle: 'short' })}
            </time>
          </div>
          {r.reason && <p className="text-xs text-muted-foreground">{t.has(`reasons.${r.reason}`) ? t(`reasons.${r.reason}`) : r.reason}</p>}
          {r.contact_id && (
            <AreaLink hide href={`/contacts?contact=${encodeURIComponent(r.contact_id)}`} className="inline-flex min-h-11 items-center text-xs text-primary hover:underline sm:min-h-0">
              {t('openContact')}
            </AreaLink>
          )}
        </li>
      ))}
    </ul>
  );
}

function IncomingHooksCardInner() {
  const t = useTranslations('IncomingHooks');
  const confirm = useConfirm();
  const [hooks, setHooks] = useState<Hook[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [log, setLog] = useState<Hook | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await authFetch(API, { cache: 'no-store' });
      const body = (await res.json().catch(() => ({}))) as { hooks?: Hook[] };
      if (!res.ok) throw new Error(String(res.status));
      setHooks(body.hooks ?? []);
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  /** One settings call; a refusal is shown in plain words and gives null. */
  async function call<T>(path: string, method: string, body?: unknown): Promise<T | null> {
    setBusy(true);
    try {
      const res = await authFetch(`${API}${path}`, { method, ...(body ? { headers: JSON_HEADERS, body: JSON.stringify(body) } : {}) });
      const payload = (await res.json().catch(() => ({}))) as T & { code?: string };
      if (res.ok) return payload;
      toast.error(payload.code && t.has(`errors.${payload.code}`) ? t(`errors.${payload.code}`) : t('saveFailed'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
    return null;
  }

  async function save(id: string | null, config: Record<string, unknown>) {
    const saved = await call<{ hook: Hook; url?: string }>(id ? `/${id}` : '', id ? 'PATCH' : 'POST', config);
    if (!saved) return;
    setDraft(null);
    if (saved.url) setAddress(saved.url);
    else toast.success(t('saved'));
    await load();
  }

  async function toggle(hook: Hook) {
    if (await call(`/${hook.id}`, 'PATCH', { enabled: !hook.enabled })) await load();
  }

  async function regenerate(hook: Hook) {
    if (!(await confirm({ title: t('renewTitle'), body: t('renewBody'), confirmLabel: t('renew'), destructive: true }))) return;
    const renewed = await call<{ url: string }>(`/${hook.id}/regenerate`, 'POST');
    if (!renewed) return;
    setAddress(renewed.url);
    await load();
  }

  async function remove(hook: Hook) {
    if (!(await confirm({ title: t('deleteTitle', { name: hook.name }), body: t('deleteBody'), confirmLabel: t('delete'), destructive: true }))) return;
    if (await call(`/${hook.id}`, 'DELETE')) await load();
  }

  const summary = (hook: Hook) => {
    const counts = hook.counts_24h ?? {};
    const waiting = (counts.failed ?? 0) + (counts.needs_review ?? 0);
    const total = Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);
    return [t(`actions.${hook.action}`), t('last24h', { count: total }), ...(waiting ? [t('attention24h', { count: waiting })] : [])].join(' · ');
  };

  return (
    <section>
      <SettingsGroup
        title={t('links')}
        footer={t('footer')}
        action={
          <Button size="sm" className="min-h-11 sm:min-h-8" disabled={loading} onClick={() => setDraft(toDraft())}>
            <Plus className="h-4 w-4" />
            {t('newLink')}
          </Button>
        }
      >
        {loading ? <SettingsBlock><PageLoading rows={2} /></SettingsBlock> : null}
        {!loading && !hooks.length ? <SettingsBlock><p className="text-sm text-muted-foreground">{t('empty')}</p></SettingsBlock> : null}
        {hooks.map((hook) => (
          <div key={hook.id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex items-center')}>
            <GroupedListRow
              title={<span className="font-medium">{hook.name}</span>}
              subtitle={summary(hook)}
              trailing={hook.enabled ? t('on') : t('off')}
              chevron
              onClick={() => setDraft(toDraft(hook))}
              className="min-w-0 flex-1"
            />
            <SettingsMoreMenu
              className="mr-2 shrink-0"
              label={t('moreFor', { name: hook.name })}
              actions={[
                { label: t('edit'), icon: Pencil, onSelect: () => setDraft(toDraft(hook)) },
                { label: t('viewLog'), icon: List, onSelect: () => setLog(hook) },
                { label: hook.enabled ? t('turnOff') : t('turnOn'), icon: Power, disabled: busy, onSelect: () => void toggle(hook) },
                { label: t('renew'), icon: RefreshCw, disabled: busy, onSelect: () => void regenerate(hook) },
                { label: t('delete'), icon: Trash2, destructive: true, disabled: busy, onSelect: () => void remove(hook) },
              ]}
            />
          </div>
        ))}
      </SettingsGroup>

      <Sheet open={draft !== null} onOpenChange={(open) => !open && setDraft(null)}>
        <SheetContent size="md" className="overflow-y-auto">
          {draft && <HookForm key={draft.id ?? 'new'} initial={draft} busy={busy} onSave={save} onTest={(body) => call<TestResult>('/test', 'POST', body)} />}
        </SheetContent>
      </Sheet>

      <Sheet open={address !== null} onOpenChange={(open) => !open && setAddress(null)}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          <SheetHeader className="p-0 pr-8">
            <SheetTitle>{t('addressTitle')}</SheetTitle>
            <SheetDescription>{t('addressDesc')}</SheetDescription>
          </SheetHeader>
          {address && <HookAddress url={address} />}
          <SettingsSheetFooter>
            <Button onClick={() => setAddress(null)}>{t('done')}</Button>
          </SettingsSheetFooter>
        </SheetContent>
      </Sheet>

      <Sheet open={log !== null} onOpenChange={(open) => !open && setLog(null)}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          {log && <HookLog key={log.id} hook={log} />}
        </SheetContent>
      </Sheet>
    </section>
  );
}

function HookLog({ hook }: { hook: Hook }) {
  const t = useTranslations('IncomingHooks');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ receipts: HookReceipt[]; total: number } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    authFetch(`${API}/${hook.id}/receipts?page=${page}`, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as { receipts: HookReceipt[]; total: number };
      })
      .then((body) => { if (live) { setData(body); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [hook.id, page]);

  return (
    <>
      <SheetHeader className="p-0 pr-8">
        <SheetTitle>{t('logTitle', { name: hook.name })}</SheetTitle>
        <SheetDescription>{t('logDesc')}</SheetDescription>
      </SheetHeader>
      {failed ? <p role="alert" className="text-sm text-destructive">{t('loadFailed')}</p> : data ? <HookReceiptRows receipts={data.receipts} /> : <PageLoading rows={4} />}
      {data && data.total > RECEIPTS_PAGE_SIZE && (
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t('newer')}</Button>
          <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={page * RECEIPTS_PAGE_SIZE >= data.total} onClick={() => setPage(page + 1)}>{t('older')}</Button>
        </div>
      )}
    </>
  );
}

function Field({ id, label, hint, value, onChange, placeholder, inputMode }: {
  id: string; label: string; hint?: string; value: string; onChange: (value: string) => void; placeholder?: string; inputMode?: 'numeric';
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} value={value} placeholder={placeholder} inputMode={inputMode} autoComplete="off" onChange={(e) => onChange(e.target.value)} />
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function HookForm({ initial, busy, onSave, onTest }: {
  initial: Draft;
  busy: boolean;
  onSave: (id: string | null, config: Record<string, unknown>) => Promise<void>;
  onTest: (body: unknown) => Promise<TestResult | null>;
}) {
  const t = useTranslations('IncomingHooks');
  const { numbers } = useWhatsAppNumbers();
  const [draft, setDraft] = useState(initial);
  const [templates, setTemplates] = useState<TemplateOption[]>([]);
  const [flows, setFlows] = useState<NamedOption[]>([]);
  const [fields, setFields] = useState<NamedOption[]>([]);
  const [sample, setSample] = useState(SAMPLE);
  const [result, setResult] = useState<TestResult | null>(null);

  useEffect(() => {
    let live = true;
    const db = createClient();
    void Promise.all([
      db.from('message_templates').select('name,language,category,body_text,template_kind').eq('status', 'APPROVED').order('name'),
      db.from('custom_fields').select('id,field_name').order('field_name'),
      authFetch('/api/flows?channel=whatsapp', { cache: 'no-store' }).then((res) => (res.ok ? res.json() : { flows: [] })),
    ]).then(([templateRows, fieldRows, flowBody]) => {
      if (!live) return;
      setTemplates(((templateRows.data as (TemplateOption & { template_kind?: string | null })[] | null) ?? []).filter((x) => !isProductTemplateKind(x.template_kind)));
      setFields(((fieldRows.data as { id: string; field_name: string }[] | null) ?? []).map((f) => ({ id: f.id, name: f.field_name })));
      setFlows(((flowBody as { flows?: (NamedOption & { status: string })[] }).flows ?? []).filter((f) => f.status === 'active'));
    }).catch(() => { if (live) toast.error(t('loadFailed')); });
    return () => { live = false; };
  }, [t]);

  const set = (change: Partial<Draft>) => {
    setDraft((prev) => ({ ...prev, ...change }));
    setResult(null);
  };
  const template = templates.find((x) => keyOf(x.name, x.language) === draft.templateKey);
  // While the list loads (or when the template is gone) the saved mapping still counts.
  const count = template ? templateVariableCount(template.body_text) : Math.max(0, ...Object.keys(draft.variables).map(Number));
  const config = toConfig(draft, count);

  const templateOptions = [
    { value: '', label: t('chooseTemplate') },
    ...templates.map((x) => ({ value: keyOf(x.name, x.language), label: x.language ? `${x.name} · ${x.language}` : x.name })),
    ...(draft.templateKey && !template ? [{ value: draft.templateKey, label: draft.templateKey.split('|')[0] }] : []),
  ];
  const flowOptions = [
    { value: '', label: t('chooseFlow') },
    ...flows.map((f) => ({ value: f.id, label: f.name })),
    ...(draft.flowId && !flows.some((f) => f.id === draft.flowId) ? [{ value: draft.flowId, label: t('flowUnavailable') }] : []),
  ];

  async function test() {
    let body: unknown;
    try {
      body = JSON.parse(sample);
    } catch {
      toast.error(t('errors.invalid_sample'));
      return;
    }
    setResult(await onTest({ config: { ...config, name: draft.name.trim() || t('newLink') }, sample: body }));
  }

  const setCustom = (index: number, change: Partial<{ field_id: string; path: string }>) =>
    set({ customFields: draft.customFields.map((f, i) => (i === index ? { ...f, ...change } : f)) });

  return (
    <>
      <SheetHeader>
        <SheetTitle>{draft.id ? t('editLink') : t('newLink')}</SheetTitle>
        <SheetDescription>{t('formDesc')}</SheetDescription>
      </SheetHeader>
      <div className="space-y-5 px-4">
        <Field id="hook-name" label={t('name')} placeholder={t('namePlaceholder')} value={draft.name} onChange={(name) => set({ name })} />
        <div className="space-y-1.5">
          <Label htmlFor="hook-action">{t('action')}</Label>
          <OptionSelect id="hook-action" value={draft.action} onValueChange={(v) => set({ action: v as HookAction })}
            options={HOOK_ACTIONS.map((a) => ({ value: a, label: t(`actions.${a}`) }))} />
        </div>
        {draft.action === 'send_template' && (
          <div className="space-y-1.5">
            <Label htmlFor="hook-template">{t('template')}</Label>
            <OptionSelect id="hook-template" value={draft.templateKey} onValueChange={(templateKey) => set({ templateKey })} options={templateOptions} />
            {template?.category?.toUpperCase() === 'MARKETING' && <p className="text-xs text-muted-foreground">{t('marketingHint')}</p>}
          </div>
        )}
        {draft.action === 'start_flow' && (
          <div className="space-y-1.5">
            <Label htmlFor="hook-flow">{t('flow')}</Label>
            <OptionSelect id="hook-flow" value={draft.flowId} onValueChange={(flowId) => set({ flowId })} options={flowOptions} />
          </div>
        )}
        {draft.action !== 'save_contact' && (
          <div className="space-y-1.5">
            <Label htmlFor="hook-number">{t('number')}</Label>
            <NumberSelect id="hook-number" numbers={numbers} value={draft.numberId} onChange={(numberId) => set({ numberId })} emptyLabel={t('defaultNumber')} />
          </div>
        )}

        <fieldset className="space-y-4 border-t border-separator pt-4">
          <legend className="sr-only">{t('fieldsTitle')}</legend>
          <div>
            <p className="text-sm font-semibold text-foreground">{t('fieldsTitle')}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('fieldsHint')}</p>
          </div>
          <Field id="hook-phone" label={t('phone')} placeholder="phone" value={draft.phone} onChange={(phone) => set({ phone })} />
          <Field id="hook-country" label={t('country')} hint={t('countryHint')} placeholder="91" inputMode="numeric" value={draft.country} onChange={(country) => set({ country })} />
          <Field id="hook-contact-name" label={t('contactName')} placeholder="name" value={draft.contactName} onChange={(contactName) => set({ contactName })} />
          <Field id="hook-email" label={t('email')} placeholder="email" value={draft.email} onChange={(email) => set({ email })} />
          <Field id="hook-consent" label={t('consent')} hint={t('consentHint')} placeholder="whatsapp_opt_in" value={draft.consentPath} onChange={(consentPath) => set({ consentPath })} />
          {draft.consentPath.trim() && (
            <Field id="hook-consent-values" label={t('consentValues')} hint={t('consentValuesHint')} placeholder="yes, true, 1" value={draft.consentValues} onChange={(consentValues) => set({ consentValues })} />
          )}
          <Field id="hook-dedupe" label={t('dedupe')} hint={t('dedupeHint')} placeholder="lead_id" value={draft.dedupe} onChange={(dedupe) => set({ dedupe })} />
          {draft.action === 'send_template' && Array.from({ length: count }, (_, i) => String(i + 1)).map((n) => (
            <Field key={n} id={`hook-var-${n}`} label={t('variable', { number: n })} value={draft.variables[n] ?? ''}
              onChange={(path) => set({ variables: { ...draft.variables, [n]: path } })} />
          ))}
          {draft.customFields.map((custom, index) => (
            <div key={index} className="flex items-end gap-2">
              <div className="min-w-0 flex-1 space-y-1.5">
                <Label htmlFor={`hook-custom-${index}`}>{t('customField')}</Label>
                <OptionSelect id={`hook-custom-${index}`} value={custom.field_id} onValueChange={(field_id) => setCustom(index, { field_id })}
                  options={[
                    { value: '', label: t('chooseField') },
                    // A field can be filled once only.
                    ...fields.filter((f) => f.id === custom.field_id || !draft.customFields.some((c) => c.field_id === f.id)).map((f) => ({ value: f.id, label: f.name })),
                  ]} />
              </div>
              <Input className="min-w-0 flex-1" aria-label={t('customFieldPath')} placeholder={t('customFieldPath')} value={custom.path} onChange={(e) => setCustom(index, { path: e.target.value })} />
              <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-9" aria-label={t('removeField')}
                onClick={() => set({ customFields: draft.customFields.filter((_, i) => i !== index) })}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          ))}
          {fields.length > draft.customFields.length && draft.customFields.length < 20 && (
            <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => set({ customFields: [...draft.customFields, { field_id: '', path: '' }] })}>
              <Plus className="h-4 w-4" />
              {t('addField')}
            </Button>
          )}
        </fieldset>
        <Field id="hook-cap" label={t('cap')} hint={t('capHint')} inputMode="numeric" value={draft.cap} onChange={(cap) => set({ cap })} />

        <div className="space-y-2 border-t border-separator pt-4">
          <Label htmlFor="hook-sample">{t('testTitle')}</Label>
          <p className="text-xs text-muted-foreground">{t('testHint')}</p>
          <Textarea id="hook-sample" rows={6} spellCheck={false} className="font-mono text-xs" value={sample} onChange={(e) => { setSample(e.target.value); setResult(null); }} />
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => void test()}>
            <FlaskConical className="h-4 w-4" />
            {t('test')}
          </Button>
          {result && <HookTestResult result={result} />}
        </div>
      </div>
      <SettingsSheetFooter cancel flush>
        <Button disabled={busy || !draft.name.trim() || !draft.phone.trim()} onClick={() => void onSave(draft.id, config)}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('save')}
        </Button>
      </SettingsSheetFooter>
    </>
  );
}

/** The dry run's answer in plain words. */
export function HookTestResult({ result }: { result: TestResult }) {
  const t = useTranslations('IncomingHooks');
  const rows: [string, string | null][] = [
    [t('phone'), result.phone],
    [t('contactName'), result.name],
    [t('email'), result.email],
    [t('consent'), result.consent === null ? null : result.consent ? t('yes') : t('no')],
    ...result.variables.map((value, i): [string, string | null] => [t('variable', { number: String(i + 1) }), value || null]),
  ];
  return (
    <div role="status" data-testid="incoming-hook-test" className="space-y-2 rounded-group border border-separator bg-grouped-surface p-3 text-xs">
      <p className="text-sm font-medium text-foreground">
        {result.would === 'skip' ? t('wouldSkip') : t(`would.${result.would}`)}
      </p>
      {result.reason && <p className="text-muted-foreground">{t.has(`reasons.${result.reason}`) ? t(`reasons.${result.reason}`) : result.reason}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-words text-foreground">{value ?? t('notFound')}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
