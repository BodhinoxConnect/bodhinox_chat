'use client';

// CommerceRulesEditor — "when this store event happens, send this WhatsApp
// template" (or SMS template, v2.3-b). Shared by the store integration cards (WooCommerce, Shopify):
//
//   <CommerceRulesEditor source="woocommerce" events={[...]} fields={[...]} />
//
// One settings row per event (its on/off state and template); the row opens a
// sheet with on/off, approved template, sending number, delay and the template
// variable → event field mapping, saved with one Save. Remove sits in the row's
// more menu behind a confirm. Reads and saves through
// /api/integrations/commerce-rules (members read, admins save; the server
// enforces both). Non-admins see the rules read-only.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Loader2, Pencil, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { PageLoading } from '@/components/ui/page-loading';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSheetFooter } from '@/components/settings/settings-row';
import { fallbackProblem, fallbackRefusalOf, FallbackRuleForm, type FallbackRefusal } from '@/components/sms/fallback-rule';
import { fallbackPart, PARENT_KINDS, shownFallback, type EditedFallback } from '@/components/sms/parent-backup';
import { RuleChannel, SmsRuleFields } from '@/components/settings/sms/sms-rule-fields';
import { NumberSelect } from '@/components/settings/numbers/number-select';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import type { CommerceEventName, CommerceSource } from '@/lib/commerce/event-rules';
import type { CommerceRulePublic } from '@/lib/integrations/commerce-rules';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';
import { countsAsMarketing } from '@/lib/fallback/flag';
import { smsCampaignsUiEnabled } from '@/lib/sms/config';

interface TemplateOption {
  id: string;
  name: string;
  language: string | null;
  category: string | null;
  body_text: string | null;
}

interface Draft {
  enabled: boolean;
  templateKey: string; // `${name}|${language}` or ''
  whatsappConfigId: string | null;
  delayMinutes: string;
  variableMap: Record<string, string>;
  /** null: by WhatsApp; '': by SMS, no template chosen yet. */
  smsTemplateId: string | null;
  /** The backup SMS (v2.3-d); undefined while it is as saved. */
  backup?: EditedFallback;
}

/** The menu value standing for an empty choice. */
const NONE = '__none__';

/** Highest positional {{n}} in a template body (0 when none). */
export function templateVariableCount(body: string | null | undefined): number {
  let max = 0;
  for (const m of (body ?? '').matchAll(/\{\{\s*(\d{1,2})\s*\}\}/g)) max = Math.max(max, Number(m[1]));
  return Math.min(max, 20);
}

/**
 * How many variables a chosen template has. One missing from the list (archived, or no longer approved) counts what is saved
 * for it: otherwise saving anything else about the rule would drop its values and Meta would refuse every later send.
 * With no template chosen (`chosen` false) there are none.
 */
export function templateVariables(template: { body_text: string | null } | undefined, saved: Record<string, string>, chosen: boolean): number {
  if (!chosen) return 0;
  return template ? templateVariableCount(template.body_text) : Math.max(0, ...Object.keys(saved).map(Number));
}

/** The variable map to save: only the variables the template has, each with a field. */
export function savedVariableMap(template: { body_text: string | null } | undefined, map: Record<string, string>): Record<string, string> {
  const count = templateVariables(template, map, true);
  return Object.fromEntries(Object.entries(map).filter(([n, field]) => Number(n) <= count && field));
}

const keyOf = (name: string, language: string | null) => `${name}|${language ?? ''}`;

function toDraft(rule: CommerceRulePublic | undefined): Draft {
  return {
    enabled: rule?.enabled ?? false,
    templateKey: rule && !rule.sms_template_id ? keyOf(rule.template_name, rule.template_language) : '',
    whatsappConfigId: rule?.whatsapp_config_id ?? null,
    delayMinutes: String(rule?.delay_minutes ?? 0),
    variableMap: rule?.variable_map ?? {},
    smsTemplateId: rule?.sms_template_id ?? null,
  };
}

export function CommerceRulesEditor({
  title,
  source,
  events,
  fields,
  onRulesChanged,
}: {
  /** The settings group's header. */
  title: ReactNode;
  source: CommerceSource;
  events: CommerceEventName[];
  /** Event fields a template variable can show, e.g. order_number, total. */
  fields: string[];
  /** After a rule was saved or removed. */
  onRulesChanged?: () => void;
}) {
  const t = useTranslations('Integrations.commerceRules');
  const fieldLabel = (f: string) => (t.has(`fields.${f}`) ? t(`fields.${f}`) : f);
  const { canEditSettings } = useAuth();
  const { numbers } = useWhatsAppNumbers();
  const [templates, setTemplates] = useState<TemplateOption[]>([]);
  const [rules, setRules] = useState<Partial<Record<CommerceEventName, CommerceRulePublic>>>({});
  const [drafts, setDrafts] = useState<Partial<Record<CommerceEventName, Draft>>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<CommerceEventName | null>(null);
  const [open, setOpen] = useState<CommerceEventName | null>(null);
  const [refusal, setRefusal] = useState<FallbackRefusal | null>(null);
  const confirm = useConfirm();

  const load = useCallback(async () => {
    try {
      const [res, tpl] = await Promise.all([
        authFetch(`/api/integrations/commerce-rules?source=${source}`, { cache: 'no-store' }),
        createClient()
          .from('message_templates')
          .select('id,name,language,category,body_text,template_kind')
          .eq('status', 'APPROVED')
          .order('name'),
      ]);
      const payload = (await res.json().catch(() => ({}))) as { rules?: CommerceRulePublic[] };
      if (!res.ok) {
        toast.error(t('loadFailed'));
        return;
      }
      const byEvent: Partial<Record<CommerceEventName, CommerceRulePublic>> = {};
      for (const rule of payload.rules ?? []) byEvent[rule.event] = rule;
      setRules(byEvent);
      setDrafts(Object.fromEntries(events.map((e) => [e, toDraft(byEvent[e])])));
      setTemplates(((tpl.data as (TemplateOption & { template_kind?: string | null })[] | null) ?? []).filter((x) => !isProductTemplateKind(x.template_kind)));
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [source, events, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const templateByKey = useMemo(
    () => new Map(templates.map((tpl) => [keyOf(tpl.name, tpl.language), tpl])),
    [templates],
  );

  /** Whether a WhatsApp message with this template counts as marketing for its backup SMS, as the server decides it (ruleBackupIsMarketing). */
  const marketing = (event: CommerceEventName, templateKey: string) =>
    event === 'checkout_abandoned' || countsAsMarketing(templateByKey.get(templateKey)?.category);

  const patch = (event: CommerceEventName, change: Partial<Draft>) =>
    setDrafts((prev) => ({ ...prev, [event]: { ...(prev[event] ?? toDraft(undefined)), ...change } }));

  async function save(event: CommerceEventName) {
    const draft = drafts[event];
    if (!draft) return;
    const sms = draft.smsTemplateId !== null;
    const [name, language] = draft.templateKey.split('|');
    if (sms ? !draft.smsTemplateId : !name) {
      toast.error(t('errors.template_invalid'));
      return;
    }
    const problem = sms ? null : fallbackProblem(draft.backup ?? null);
    if (problem) return setRefusal(problem);
    const saved = toDraft(rules[event]);
    const nowMarketing = marketing(event, draft.templateKey) && !marketing(event, saved.templateKey);
    const variableMap = sms ? Object.fromEntries(Object.entries(draft.variableMap).filter(([, field]) => field)) : savedVariableMap(templateByKey.get(draft.templateKey), draft.variableMap);
    setBusy(event);
    try {
      const res = await authFetch('/api/integrations/commerce-rules', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          event,
          enabled: draft.enabled,
          ...(sms ? { smsTemplateId: draft.smsTemplateId } : { templateName: name, templateLanguage: language || null }),
          whatsappConfigId: draft.whatsappConfigId,
          delayMinutes: Number(draft.delayMinutes),
          variableMap,
          // Left out while nobody changed it: the stored one stays.
          ...(sms ? {} : fallbackPart(draft.backup, rules[event]?.fallback, nowMarketing)),
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as { rule?: CommerceRulePublic; code?: string };
      if (!res.ok || !payload.rule) {
        const refused = fallbackRefusalOf(payload);
        if (refused) return setRefusal(refused);
        toast.error(payload.code && t.has(`errors.${payload.code}`) ? t(`errors.${payload.code}`) : t('saveFailed'));
        return;
      }
      setRules((prev) => ({ ...prev, [event]: payload.rule }));
      setDrafts((prev) => ({ ...prev, [event]: toDraft(payload.rule) }));
      setOpen(null);
      onRulesChanged?.();
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(null);
    }
  }

  async function remove(event: CommerceEventName) {
    const ok = await confirm({
      title: t('removeTitle', { event: t(`events.${event}`) }),
      body: t('removeBody'),
      confirmLabel: t('remove'),
      destructive: true,
    });
    if (!ok) return;
    setBusy(event);
    try {
      const res = await authFetch(`/api/integrations/commerce-rules?source=${source}&event=${event}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) {
        toast.error(t('saveFailed'));
        return;
      }
      setRules((prev) => ({ ...prev, [event]: undefined }));
      onRulesChanged?.();
      setDrafts((prev) => ({ ...prev, [event]: toDraft(undefined) }));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(null);
    }
  }

  /** Closing the sheet without saving drops the unsaved changes. */
  const close = () => {
    if (open) setDrafts((prev) => ({ ...prev, [open]: toDraft(rules[open]) }));
    setRefusal(null);
    setOpen(null);
  };

  const summary = (event: CommerceEventName) => {
    const rule = rules[event];
    if (!rule) return t('notSetUp');
    return [
      ...(rule.sms_template_id ? [t('sms.sms')] : []),
      rule.template_language ? `${rule.template_name} · ${rule.template_language}` : rule.template_name,
      t('delayMinutes', { count: rule.delay_minutes }),
    ].join(' · ');
  };

  const draft = open ? (drafts[open] ?? toDraft(undefined)) : null;
  const template = draft ? templateByKey.get(draft.templateKey) : undefined;
  const bySms = !!draft && draft.smsTemplateId !== null;
  const count = bySms ? 0 : templateVariables(template, draft?.variableMap ?? {}, !!draft?.templateKey);
  const disabled = !canEditSettings || (open !== null && busy === open);
  const id = `${source}-${open ?? ''}`;

  return (
    <SettingsGroup title={title} footer={t('consentNote')}>
      {loading ? (
        <SettingsBlock><PageLoading rows={3} /></SettingsBlock>
      ) : (
        <>
          {templates.length === 0 && (
            <GroupedListRow title={<span className="text-muted-foreground">{t('noTemplates')}</span>} className="[&_.truncate]:whitespace-normal" />
          )}
          {events.map((event) => {
            const rule = rules[event];
            return (
              <div key={event} className="relative flex items-center not-first:before:absolute not-first:before:top-0 not-first:before:right-0 not-first:before:left-4 not-first:before:h-px not-first:before:bg-separator">
                <GroupedListRow
                  title={<span className="font-medium">{t(`events.${event}`)}</span>}
                  subtitle={summary(event)}
                  trailing={rule ? (rule.enabled ? t('on') : t('off')) : undefined}
                  chevron
                  onClick={() => setOpen(event)}
                  className="min-w-0 flex-1"
                />
                {canEditSettings && rule && (
                  <SettingsMoreMenu
                    className="mr-2 shrink-0"
                    label={t('moreFor', { event: t(`events.${event}`) })}
                    actions={[
                      { label: t('edit'), icon: Pencil, onSelect: () => setOpen(event) },
                      { label: t('remove'), icon: Trash2, destructive: true, disabled: busy === event, onSelect: () => void remove(event) },
                    ]}
                  />
                )}
              </div>
            );
          })}
        </>
      )}

      <Sheet open={open !== null} onOpenChange={(next) => !next && close()}>
        <SheetContent size="md" className="overflow-y-auto">
          {open && draft && (
            <>
              <SheetHeader>
                <SheetTitle>{t(`events.${open}`)}</SheetTitle>
                <SheetDescription>{t(bySms ? 'sms.blocked' : 'consentNote')}</SheetDescription>
              </SheetHeader>
              <div className="space-y-4 px-4">
                <div className="flex min-h-11 items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-foreground text-sm font-medium">{t('enabled')}</p>
                    {!bySms && template?.category?.toUpperCase() === 'MARKETING' && (
                      <p className="text-muted-foreground text-xs">{t('marketingHint')}</p>
                    )}
                  </div>
                  <Switch
                    checked={draft.enabled}
                    disabled={disabled}
                    onCheckedChange={(checked) => patch(open, { enabled: checked === true })}
                    aria-label={t('enabled')}
                  />
                </div>
                {(smsCampaignsUiEnabled() || bySms) && (
                  <RuleChannel value={bySms ? 'sms' : 'whatsapp'} disabled={disabled} onChange={(channel) => {
                    const saved = toDraft(rules[open]);
                    const same = (saved.smsTemplateId !== null) === (channel === 'sms');
                    patch(open, same ? { templateKey: saved.templateKey, smsTemplateId: saved.smsTemplateId, variableMap: saved.variableMap }
                      : { templateKey: '', smsTemplateId: channel === 'sms' ? '' : null, variableMap: {} });
                  }} />
                )}
                {bySms && draft.smsTemplateId !== null && (
                  <SmsRuleFields id={id} fields={fields} fieldLabel={fieldLabel} disabled={disabled} reminders={open === 'checkout_abandoned'}
                    value={{ smsTemplateId: draft.smsTemplateId, variableMap: draft.variableMap }} onChange={(next) => patch(open, next)} />
                )}
                {!bySms && <><div className="space-y-1.5">
                  <Label htmlFor={`${id}-template`}>{t('template')}</Label>
                  <Select
                    value={draft.templateKey || NONE}
                    disabled={disabled}
                    onValueChange={(v) => patch(open, { templateKey: !v || v === NONE ? '' : String(v) })}
                  >
                    <SelectTrigger id={`${id}-template`} className="min-h-11 w-full bg-card sm:min-h-9">
                      <SelectValue>{(v: string) => (v === NONE ? t('chooseTemplate') : v.replaceAll('|', ' · '))}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>{t('chooseTemplate')}</SelectItem>
                      {draft.templateKey && !template && (
                        <SelectItem value={draft.templateKey}>{draft.templateKey.replaceAll('|', ' · ')}</SelectItem>
                      )}
                      {templates.map((tpl) => (
                        <SelectItem key={tpl.id} value={keyOf(tpl.name, tpl.language)}>
                          {tpl.name}{tpl.language ? ` · ${tpl.language}` : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-number`}>{t('number')}</Label>
                  <NumberSelect
                    id={`${id}-number`}
                    numbers={numbers}
                    value={draft.whatsappConfigId}
                    disabled={disabled}
                    emptyLabel={t('defaultNumber')}
                    onChange={(value) => patch(open, { whatsappConfigId: value })}
                  />
                </div></>}
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-delay`}>{t('delay')}</Label>
                  <Input
                    id={`${id}-delay`}
                    type="number"
                    min={0}
                    max={10080}
                    inputMode="numeric"
                    value={draft.delayMinutes}
                    disabled={disabled}
                    onChange={(e) => patch(open, { delayMinutes: e.target.value })}
                  />
                </div>
                {count > 0 && (
                  <div className="space-y-2">
                    <p className="text-foreground text-sm font-medium">{t('variables')}</p>
                    {Array.from({ length: count }, (_, i) => String(i + 1)).map((n) => (
                      <div key={n} className="flex items-center gap-2 text-sm">
                        <span className="text-muted-foreground w-12 shrink-0 font-mono text-xs">{`{{${n}}}`}</span>
                        <Select
                          value={draft.variableMap[n] || NONE}
                          disabled={disabled}
                          onValueChange={(v) => patch(open, { variableMap: { ...draft.variableMap, [n]: !v || v === NONE ? '' : String(v) } })}
                        >
                          <SelectTrigger aria-label={`{{${n}}}`} className="min-h-11 w-full bg-card sm:min-h-9">
                            <SelectValue>{(v: string) => (v === NONE ? t('noValue') : fieldLabel(v))}</SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NONE}>{t('noValue')}</SelectItem>
                            {fields.map((f) => (
                              <SelectItem key={f} value={f}>{fieldLabel(f)}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    ))}
                  </div>
                )}
                {!bySms && (
                  <FallbackRuleForm key={open} value={shownFallback(draft.backup, rules[open]?.fallback)} onChange={(backup) => { patch(open, { backup }); setRefusal(null); }}
                    marketing={marketing(open, draft.templateKey)} kinds={PARENT_KINDS} fields={fields.map((f) => ({ value: f, label: fieldLabel(f) }))}
                    refusal={refusal} disabled={disabled} />
                )}
              </div>
              {canEditSettings && (
                <SettingsSheetFooter flush>
                  <Button type="button" variant="outline" onClick={close}>{t('cancel')}</Button>
                  <Button type="button" disabled={disabled || !(bySms ? draft.smsTemplateId : draft.templateKey)} onClick={() => void save(open)}>
                    {busy === open && <Loader2 className="h-4 w-4 animate-spin" />}
                    {t('save')}
                  </Button>
                </SettingsSheetFooter>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>
    </SettingsGroup>
  );
}
