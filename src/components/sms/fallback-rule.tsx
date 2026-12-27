'use client';

// v2.3-d: "If WhatsApp cannot deliver, send an SMS": the one form for a campaign, a flow's Send template step, a store rule and an order message.
// The parent keeps the state (FallbackForm, null = switched off), says what may fill a variable, and saves fallbackBody(form). The form reads the
// templates and the connection itself, and shows a refusal of the server at its field. Drawn only while NEXT_PUBLIC_SEND_FALLBACK_ENABLED is on.
// v2.3-e: with NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED a second part, the email (fallback-email.tsx), after the SMS or without one.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { SmsPreview } from '@/components/broadcasts/sms/sms-preview';
import { SetupNotice, useCustomFields, useSmsTemplates } from '@/components/broadcasts/sms/sms-steps';
import { callSms, useSmsErrorText, useSmsRights } from '@/components/settings/sms/sms-client';
import { fieldNotes, FormField } from '@/components/settings/sms/template-form';
import { Checkbox } from '@/components/ui/checkbox';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { useCan } from '@/hooks/use-can';
import { planAllows, usePlan } from '@/lib/billing/client';
import { emailStepOf, FALLBACK_MAX, FALLBACK_MAX_DEFAULT, fallbackSteps, sendFallbackEmailUiEnabled, sendFallbackUiEnabled, smsStepOf, type SavedFallback } from '@/lib/fallback/flag';
import type { FallbackEmailStep, FallbackValue } from '@/lib/fallback/rule';
import { hasPlaceholder } from '@/lib/flows/sms-step';
import type { SmsConnectionDto } from '@/lib/sms/connection';
import { fillSmsMarks, smsValueProblem } from '@/lib/sms/render';
import type { SmsTemplateDto } from '@/lib/sms/templates';
import type { SmsTag, SmsVariable } from '@/lib/sms/types';
import { emailErrorBox, emailSources, emailTextProblem, FallbackEmailPart } from './fallback-email';

export interface FallbackForm {
  /** '' until one is chosen. */
  templateId: string;
  values: Record<string, FallbackValue>;
  /** The SMS is switched off, and the email goes alone. */
  smsOff?: true;
  /** The email part (v2.3-e). While its switch is off nothing shows it, and it stays as it was saved. */
  email?: FallbackEmailStep;
  onMarketingLimit: boolean;
  /** As typed; campaigns only. */
  max?: string;
  optOutInText: boolean;
}
/** `field`: max, template_id, values, values.<variable>, email, email.subject, email.text, email.values.<name>, or null for the whole form. */
export interface FallbackRefusal { code: string; field: string | null }
/** A field that can fill a variable. `tag`: only variables of this kind (a contact field); without it all of them (an event field). */
export interface FallbackField { value: string; label: string; tag?: SmsTag }

const EMPTY: FallbackForm = { templateId: '', values: {}, onMarketingLimit: false, optOutInText: false };

/** A saved rule as the form holds it; null for none. */
export function toFallbackForm(saved: SavedFallback | null | undefined): FallbackForm | null {
  if (!saved) return null;
  const sms = smsStepOf(saved.rule), email = emailStepOf(saved.rule);
  return { templateId: sms?.template_id ?? '', values: sms?.values ?? {}, ...(email ? { email, ...(sms ? {} : { smsOff: true as const }) } : {}), onMarketingLimit: saved.rule.on_marketing_limit, optOutInText: saved.optOutInText === true, ...(saved.max === undefined ? {} : { max: String(saved.max) }) };
}
/** Without its email part: a copied campaign while the email is switched off, or the server would refuse it. */
export function withoutEmail(saved: SavedFallback | null | undefined): SavedFallback | null {
  const steps = saved && fallbackSteps(smsStepOf(saved.rule), undefined);
  return steps ? { ...saved, rule: { ...saved.rule, steps } } : null;
}
/** The most backups as a number; null for anything but a whole number in the limits. */
export function fallbackMax(form: FallbackForm | null): number | null {
  const n = /^\d{1,6}$/.test(form?.max?.trim() ?? '') ? Number(form!.max) : 0;
  return n >= 1 && n <= FALLBACK_MAX ? n : null;
}
const hasStopLink = (form: FallbackForm) => Object.values(form.values).some((v) => v.type === 'stop_link');
/** What the server takes; undefined while it is off or has neither a template nor an email part. A flow keeps only `.rule`. */
export function fallbackBody(form: FallbackForm | null): SavedFallback | undefined {
  const steps = form && fallbackSteps(form.templateId ? { channel: 'sms', template_id: form.templateId, values: form.values } : undefined, form.email);
  if (!steps) return undefined;
  const max = fallbackMax(form);
  return {
    rule: { steps, on_marketing_limit: form.onMarketingLimit },
    ...(max === null ? {} : { max }),
    ...(form.optOutInText && !hasStopLink(form) ? { optOutInText: true } : {}),
  };
}
/** What is missing before the parent can be sent or saved, as a refusal for the form; null when nothing is. The server checks the rest. */
export function fallbackProblem(form: FallbackForm | null): FallbackRefusal | null {
  if (!form) return null;
  if (!form.templateId && !form.smsOff) return { code: 'smsNeedsTemplate', field: 'template_id' };
  const empty = Object.entries(form.values).find(([, v]) => v.type === 'static' && !v.value.trim());
  if (empty) return { code: 'smsNeedsValue', field: `values.${empty[0]}` };
  for (const part of ['subject', 'text'] as const) {
    const problem = form.email && sendFallbackEmailUiEnabled() ? emailTextProblem(form.email, part) : null;
    if (problem) return { code: problem, field: `email.${part}` };
  }
  return form.max !== undefined && fallbackMax(form) === null ? { code: 'invalid_rule', field: 'max' } : null;
}
/** The refusal in an error of requestBroadcastCreation or saveCampaignDraft, or in a refusing answer { error, code, field }; null for any other one. */
export function fallbackRefusalOf(error: unknown): FallbackRefusal | null {
  const { code, field } = (error ?? {}) as { code?: unknown; field?: unknown };
  return typeof code === 'string' && (field === null || typeof field === 'string') ? { code, field } : null;
}

/** The values a template starts with: what a variable of the same name had, and our stop link in a promotional template made for it. */
export function startFallbackValues(template: Pick<SmsTemplateDto, 'category' | 'url_host' | 'variables'>, before: Record<string, FallbackValue>, host: string): Record<string, FallbackValue> {
  const link = template.category === 'promotional' && template.url_host === host ? template.variables.find((v) => v.tag === 'url')?.name : undefined;
  return Object.fromEntries(template.variables.map(({ name, tag }): [string, FallbackValue] => {
    const kept = Object.hasOwn(before, name) ? before[name] : undefined;
    const fits = kept && (kept.type === 'static' ? kept.value.trim() : kept.type !== 'stop_link' || tag === 'url');
    return [name, fits ? kept : name === link ? { type: 'stop_link' } : { type: 'static', value: '' }];
  }));
}

/** Puts the cursor in the refused field, or on the message when the field is not on the screen. */
export function focusRefused(root: Pick<HTMLElement, 'querySelectorAll' | 'querySelector'> | null, field: string | null) {
  const box = [...(root?.querySelectorAll<HTMLElement>('[data-backup-field]') ?? [])].find((e) => e.dataset.backupField === field);
  (box?.querySelector<HTMLElement>('button, [role="checkbox"], [role="switch"], textarea, input:not([aria-hidden="true"])') ?? box ?? root?.querySelector<HTMLElement>('[data-backup-error]'))?.focus();
}

export interface FallbackRuleFormProps {
  value: FallbackForm | null;
  /** Every change; the parent also clears its `refusal` here. */
  onChange: (value: FallbackForm | null) => void;
  /** The WhatsApp message counts as marketing (countsAsMarketing): only promotional templates fit, and the tick for Meta's limit shows. */
  marketing: boolean;
  /** The email counts as marketing whatever the WhatsApp message is: a campaign. Without it `marketing` decides. */
  emailMarketing?: boolean;
  /** What may fill a variable here, as the server allows it for this parent. */
  kinds: readonly FallbackValue['type'][];
  /** For the kind 'field'. */
  fields?: readonly FallbackField[];
  /** A campaign: asks for the most people to send a backup to. */
  withMax?: boolean;
  /** The server's last refusal, or fallbackProblem(value). A new object moves the cursor to the field. */
  refusal?: FallbackRefusal | null;
  /** An error the parent has in words already, by field (a flow's publish check). */
  errorAt?: (field: string) => string | undefined;
  /** False where nobody can confirm that the approved text says how to stop (a flow). */
  confirmStop?: boolean;
  /** What the preview shows for a value; '' or no function shows its name in brackets. */
  sampleOf?: (value: FallbackValue) => string;
  /** The box for a typed text, for one that takes {{...}} (a flow). It names and describes itself. */
  renderText?: (row: { id: string; label: string; value: string; onChange: (text: string) => void; error?: string }) => ReactNode;
  /** The button that inserts a {{...}} in the email, for a flow; elsewhere the email offers `fields` and the custom fields. */
  renderPicker?: (id: string, insert: (mark: string) => void) => ReactNode;
  disabled?: boolean;
}

export function FallbackRuleForm(props: FallbackRuleFormProps) {
  const { value, onChange, withMax, disabled, kinds, fields = [], errorAt, sampleOf, renderPicker } = props;
  const t = useTranslations('Sms.backup');
  const ts = useTranslations('Campaigns.sms');
  const tp = useTranslations('Broadcasts.wizard.personalize');
  const allowed = planAllows(usePlan(), 'sms');
  const root = useRef<HTMLDivElement>(null);
  const refusal = props.refusal ?? null, email = value?.email;
  const refusedAt = refusal?.field ? emailErrorBox(email, refusal.field) : null;
  useEffect(() => { if (refusal) focusRefused(root.current, refusedAt); }, [refusal, refusedAt]);
  const refusedText = useRefusedText(value, refusal);
  const shown = sendFallbackUiEnabled(), withEmail = sendFallbackEmailUiEnabled();
  const customFields = useCustomFields(shown && value !== null && kinds.includes('custom_field'));
  if (!shown) return null;

  const smsOn = value !== null && !value.smsOff;
  const start = { ...EMPTY, ...(withMax ? { max: String(FALLBACK_MAX_DEFAULT) } : {}) };
  const switchSms = (on: boolean) => {
    if (on) return onChange({ ...(value ?? start), smsOff: undefined });
    onChange(email ? { ...value!, ...EMPTY, onMarketingLimit: value!.onMarketingLimit, smsOff: true } : null);
  };
  const said = (field: string) => (refusedAt === field ? refusedText : null) ?? errorAt?.(field)
    ?? Object.keys(email?.values ?? {}).map((name) => `email.values.${name}`).filter((f) => emailErrorBox(email, f) === field).map((f) => errorAt?.(f)).find(Boolean) ?? null;
  const valueText = (v: FallbackValue, name: string): string => {
    const sample = sampleOf ? sampleOf(v) : v.type === 'static' ? v.value : '';
    if (sample.trim()) return sample.trim();
    const label = v.type === 'stop_link' ? ts('stopLink') : v.type === 'field' ? fields.find((f) => f.value === v.value)?.label
      : v.type === 'custom_field' ? customFields?.find((f) => f.id === v.value)?.field_name : null;
    return `[${label ?? name}]`;
  };
  // Below both parts, or in the SMS part when it is the only one.
  const common = value && <CommonFields {...props} value={value} maxSaid={said('max')} />;
  // Each part shows what is about its own fields; without the SMS part there is nobody else for the rest.
  const elsewhere = withEmail && (refusedAt === 'max' || (!!email && !!refusedAt?.startsWith('email')));
  return (
    <div ref={root} data-testid="backup-sms" className="min-w-0 space-y-4 rounded-xl border border-border p-4">
      <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm font-medium text-foreground">
        <span className="flex min-w-0 flex-wrap items-center gap-2">{t('title')}{!allowed && <UpgradeBadge />}</span>
        {/* Without SMS in the plan a rule can still be taken out. */}
        <Switch checked={smsOn} disabled={disabled || (!allowed && !smsOn)} onCheckedChange={switchSms} />
      </label>
      {smsOn && <SmsFields {...props} value={value} refusal={elsewhere ? null : refusal} refusedText={elsewhere ? null : refusedText} customFields={customFields} valueText={valueText} common={withEmail ? null : common} />}
      {!smsOn && !elsewhere && refusedText && <GeneralError text={refusedText} />}
      {withEmail && (
        <FallbackEmailPart email={email} afterSms={smsOn} marketing={props.emailMarketing ?? props.marketing} customLoaded={customFields !== null} said={said} valueText={valueText} renderPicker={renderPicker} disabled={disabled}
          sources={renderPicker ? null : emailSources(fields, (customFields ?? []).map((f) => ({ id: f.id, name: f.field_name, label: `${tp('typeCustom')}: ${f.field_name}` })))}
          onChange={(next) => {
            if (next) return onChange({ ...(value ?? { ...start, smsOff: true }), email: next });
            const { email: _email, ...rest } = value!;
            void _email;
            onChange(rest.smsOff ? null : rest);
          }} />
      )}
      {withEmail && common && <div className="space-y-4 border-t border-border pt-4 empty:hidden">{common}</div>}
    </div>
  );
}

const GeneralError = ({ text }: { text: string }) => <p data-backup-error role="alert" tabIndex={-1} className="text-sm text-destructive outline-none">{text}</p>;

/** A refusal in words. */
function useRefusedText(value: FallbackForm | null, refusal: FallbackRefusal | null): string | null {
  const t = useTranslations('Sms.backup');
  const ts = useTranslations('Campaigns.sms');
  const tv = useTranslations('Validation.flows');
  if (!refusal) return null;
  const { code, field } = refusal, name = field?.startsWith('values.') ? field.slice(7) : '';
  if (field === 'max') return t('maxError', { max: FALLBACK_MAX });
  if (code === 'fallback_email_off') return t('emailSwitchedOff');
  if (code === 'invalid_rule' && field?.startsWith('email.')) return tv('backupEmailValue');
  if (code === 'invalid_rule' && name) return t('valueGone');
  if (code === 'sms_not_connected' || code === 'sms_opt_out_missing') return ts(`errors.${code}`);
  if (tv.has(code)) return tv(code, { name });
  if (code === 'fallback_off') return t(value?.smsOff ? 'emailSwitchedOff' : 'switchedOff');
  return t(value?.email ? 'backupIncomplete' : 'incomplete');
}

/** What counts for both parts: Meta's marketing limit, and the most people of a campaign. */
function CommonFields({ value, onChange, marketing, withMax, disabled, maxSaid }: FallbackRuleFormProps & { value: FallbackForm; maxSaid: string | null }) {
  const t = useTranslations('Sms.backup');
  const id = useId(), withEmail = sendFallbackEmailUiEnabled();
  const maxField = `${id}-max`;
  const maxError = maxSaid ?? (fallbackMax(value) === null ? t('maxError', { max: FALLBACK_MAX }) : null);
  return (
    <>
      {marketing && (
        <div className="text-sm">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-foreground">
            <Checkbox checked={value.onMarketingLimit} disabled={disabled} aria-describedby={`${id}-limit`} onCheckedChange={(on) => onChange({ ...value, onMarketingLimit: on === true })} />
            {t('marketingLimit')}
          </label>
          <p id={`${id}-limit`} className="text-xs text-muted-foreground">{t(withEmail ? 'marketingLimitHintAny' : 'marketingLimitHint')}</p>
        </div>
      )}
      {withMax && (
        <div data-backup-field="max">
          <FormField id={maxField} label={t(withEmail ? 'maxAny' : 'max')} hint={t(withEmail ? 'maxHintAny' : 'maxHint')} error={maxError}>
            <Input id={maxField} value={value.max ?? ''} inputMode="numeric" maxLength={6} autoComplete="off" disabled={disabled} aria-invalid={!!maxError || undefined} aria-describedby={fieldNotes(maxField)}
              onChange={(e) => onChange({ ...value, max: e.target.value })} className="min-h-11 max-w-40 bg-muted sm:min-h-9" />
          </FormField>
        </div>
      )}
    </>
  );
}

const sourceOf = (v: FallbackValue) => (v.type === 'field' || v.type === 'custom_field' ? `${v.type}:${v.value}` : v.type);
const valueOf = (source: string): FallbackValue => {
  if (source === 'stop_link') return { type: 'stop_link' };
  const at = source.indexOf(':');
  return at < 0 ? { type: 'static', value: '' } : { type: source.slice(0, at) as 'field' | 'custom_field', value: source.slice(at + 1) };
};

/** Whether the workspace has no working SMS connection. Only who manages it may ask; for the others the server says so when they save. */
function useNotConnected(mayRead: boolean): boolean {
  const [not, setNot] = useState(false);
  useEffect(() => {
    if (!mayRead) return;
    let live = true;
    void callSms<{ connection: SmsConnectionDto | null }>('connection').then((answer) => { if (live && answer.ok) setNot(answer.data.connection?.status !== 'active'); });
    return () => { live = false; };
  }, [mayRead]);
  return not;
}

function SmsFields({ value, onChange, marketing, kinds, fields = [], withMax, refusal, refusedText, errorAt, confirmStop = true, renderText, disabled, customFields, valueText, common }: FallbackRuleFormProps & {
  value: FallbackForm; refusal: FallbackRefusal | null; refusedText: string | null; customFields: ReturnType<typeof useCustomFields>; valueText: (value: FallbackValue, name: string) => string;
  /** The fields that count for the whole backup, when they stand here. */
  common: ReactNode;
}) {
  const t = useTranslations('Sms.backup');
  const ts = useTranslations('Campaigns.sms');
  const tt = useTranslations('Sms.templates');
  const tp = useTranslations('Broadcasts.wizard.personalize');
  const tv = useTranslations('Validation.flows');
  const hints = useTranslations('Sms.test.hints');
  const errorText = useSmsErrorText();
  const id = useId();
  const { channels: canConnect, readTemplates } = useSmsRights();
  const admin = useCan('edit-settings');
  const { templates, retry } = useSmsTemplates();
  const notConnected = useNotConnected(canConnect);

  const all = Array.isArray(templates) ? templates : [];
  const chosen = all.find((x) => x.id === value.templateId);
  // A marketing message takes a promotional template only; one chosen before stays in the list, with its error.
  const list = all.filter((x) => !marketing || x.category === 'promotional' || x === chosen);
  const usable = all.some((x) => x.tested_at && (!marketing || x.category === 'promotional'));
  const values = value.values;

  // The template was changed since the rule was saved: values for the variables it has now.
  const names = chosen?.variables.map((v) => v.name) ?? [];
  const stale = !!chosen && !disabled && (names.length !== Object.keys(values).length || names.some((name) => !Object.hasOwn(values, name)));
  useEffect(() => { if (stale) onChange({ ...value, values: startFallbackValues(chosen, values, window.location.hostname) }); }, [stale, chosen, value, values, onChange]);

  const pick = (templateId: string) => {
    const template = list.find((x) => x.id === templateId);
    if (template) onChange({ ...value, templateId, values: startFallbackValues(template, values, window.location.hostname), optOutInText: false });
  };
  const set = (name: string, next: FallbackValue) => onChange({ ...value, values: { ...values, [name]: next } });

  /** What the server or the parent says about a field. */
  const said = (field: string) => (refusal?.field === field ? refusedText : null) ?? errorAt?.(field) ?? null;

  const setup = !readTemplates ? { title: ts('noTemplatesAccessTitle'), body: t('noAccess'), link: false }
    : notConnected ? { title: ts('notConnectedTitle'), body: ts('notConnectedAdmin'), link: true }
    : !Array.isArray(templates) || usable ? null
    : marketing && all.length ? { title: t('noPromoTitle'), body: `${tv('smsNotPromotional')} ${ts(canConnect ? 'untestedAdmin' : 'untestedAgent')}`, link: canConnect }
    : { title: ts(all.length ? 'untestedTitle' : 'noTemplateTitle'), link: canConnect,
      body: ts(canConnect ? (all.length ? 'untestedAdmin' : 'noTemplateAdmin') : (all.length ? 'untestedAgent' : 'noTemplateAgent')) };
  const promotional = chosen?.category === 'promotional';
  const mustStop = promotional && !hasStopLink(value);
  const drawn = !setup && (refusal?.field === 'template_id' || (withMax && refusal?.field === 'max') || (mustStop && refusal?.field === 'values')
    || names.some((name) => refusal?.field === `values.${name}`));
  const general = refusedText && !drawn && <GeneralError text={refusedText} />;
  if (setup) return <><SetupNotice {...setup} />{general}</>;
  if (templates === 'failed') return <><InlineError message={ts('loadFailed')} onRetry={retry} />{general}</>;

  const loaded = templates !== null;
  const templateError = said('template_id') ?? (!loaded || !value.templateId ? null : !chosen ? t('templateGone') : !chosen.tested_at ? tv('smsTemplateUntested')
    : marketing && !promotional ? tv('smsNotPromotional') : null);
  const templateField = `${id}-template`;

  const shown = (variable: string): string => {
    const v = Object.hasOwn(values, variable) ? values[variable] : undefined;
    return v ? valueText(v, variable) : `[${variable}]`;
  };

  return (
    <>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      {general}
      <div data-backup-field="template_id">
        <FormField id={templateField} label={ts('steps.template')} error={templateError}>
          <OptionSelect id={templateField} className="min-h-11 sm:min-h-9" value={value.templateId} onValueChange={pick} disabled={disabled || !loaded} invalid={!!templateError}
            aria-describedby={fieldNotes(templateField)} placeholder={ts('templateTitle')}
            options={list.map((x) => ({ value: x.id, disabled: !x.tested_at, label: `${x.name} · ${tt(`categories.${x.category}`)}${x.tested_at ? '' : ` · ${tt('notTested')}`}` }))} />
        </FormField>
      </div>
      {chosen?.variables.map((v, i) => (
        <ValueRow key={`${chosen.id}:${v.name}`} id={`${id}-value-${i}`} template={chosen} variable={v} value={Object.hasOwn(values, v.name) ? values[v.name] : { type: 'static', value: '' }}
          onChange={(next) => set(v.name, next)} said={said(`values.${v.name}`)} renderText={renderText} disabled={disabled} customLoaded={customFields !== null}
          sources={[
            ...(kinds.includes('static') ? [{ value: 'static', label: tp('typeStatic') }] : []),
            ...(kinds.includes('stop_link') && v.tag === 'url' ? [{ value: 'stop_link', label: ts('stopLink') }] : []),
            ...(kinds.includes('field') ? fields.filter((f) => !f.tag || f.tag === v.tag).map((f) => ({ value: `field:${f.value}`, label: f.label })) : []),
            ...(customFields ?? []).map((f) => ({ value: `custom_field:${f.id}`, label: `${tp('typeCustom')}: ${f.field_name}` })),
          ]}
          hint={hints(v.tag, { host: chosen.url_host ?? '', max: 40 })} valueError={(text) => {
            if (!renderText && hasPlaceholder(text)) return tv('smsValueDoesNotFit', { name: v.name });
            const problem = hasPlaceholder(text) ? null : smsValueProblem(chosen, v, text);
            return problem ? errorText(problem) : null;
          }} />
      ))}
      {promotional && <p className="text-xs text-muted-foreground">{ts('promoRuleOne')}</p>}
      {mustStop && (
        <div data-backup-field="values" role="group" aria-labelledby={`${id}-stop`} aria-describedby={`${id}-stop-error`} tabIndex={-1} className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-sm outline-none">
          <p id={`${id}-stop`} className="font-medium text-foreground">{ts('stopTitle')}</p>
          <p className="text-muted-foreground">{ts(chosen.variables.some((v) => v.tag === 'url') ? 'stopUseLink' : 'stopNoLink')}</p>
          {confirmStop && (admin ? (
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-foreground">
              <Checkbox checked={value.optOutInText} disabled={disabled} aria-describedby={`${id}-stop-error`} onCheckedChange={(on) => onChange({ ...value, optOutInText: on === true })} />
              {ts('stopInText')}
            </label>
          ) : <p className="text-muted-foreground">{t('stopAskAdmin')}</p>)}
          {said('values') && <p id={`${id}-stop-error`} role="alert" className="text-xs text-destructive">{said('values')}</p>}
        </div>
      )}
      {common}
      {chosen && <SmsPreview emptyLabel={ts('previewEmpty')} sender={chosen.sender_header} text={fillSmsMarks(chosen, shown)} />}
    </>
  );
}

function ValueRow({ id, template, variable, value, onChange, said, sources, customLoaded, hint, valueError, renderText, disabled }: {
  id: string; template: SmsTemplateDto; variable: SmsVariable; value: FallbackValue; onChange: (value: FallbackValue) => void; said: string | null;
  sources: { value: string; label: string }[]; customLoaded: boolean; hint: string; valueError: (text: string) => string | null; renderText: FallbackRuleFormProps['renderText']; disabled?: boolean;
}) {
  const t = useTranslations('Sms.backup');
  const ts = useTranslations('Campaigns.sms');
  const tp = useTranslations('Broadcasts.wizard.personalize');
  const tr = useTranslations('Integrations.commerceRules.sms');
  const source = sourceOf(value), typed = value.type === 'static';
  const gone = !sources.some((s) => s.value === source) && (value.type !== 'custom_field' || customLoaded);
  const choose = gone || sources.length > 1;
  // The refusal belongs to the text box when there is one, else to the choice above it.
  const inText = typed && !gone;
  const sourceError = gone ? said ?? t('valueGone') : inText ? null : said;
  const textError = inText ? said ?? valueError(value.value) : null;
  const text = `${id}-text`, label = choose ? tp('staticValue') : variable.name;
  return (
    <div role="group" aria-label={variable.name} className="space-y-3">
      {choose && (
        <div data-backup-field={inText ? undefined : `values.${variable.name}`}>
          <FormField id={id} label={variable.name} error={sourceError}
            hint={value.type === 'stop_link' ? ts('stopLinkHint', { host: template.url_host ?? '' }) : typed ? null : t('emptyValue')}>
            <OptionSelect id={id} className="min-h-11 sm:min-h-9" value={source} onValueChange={(next) => onChange(valueOf(next))} disabled={disabled} invalid={!!sourceError}
              aria-describedby={fieldNotes(id)} placeholder={tr('chooseField')} options={sources} />
          </FormField>
        </div>
      )}
      {inText && (
        <div data-backup-field={`values.${variable.name}`}>
          {renderText ? renderText({ id: text, label, value: value.value, onChange: (next) => onChange({ type: 'static', value: next }), ...(textError ? { error: textError } : {}) }) : (
            <FormField id={text} label={label} hint={hint} error={textError}>
              <Input id={text} value={value.value} maxLength={500} autoComplete="off" disabled={disabled} aria-invalid={!!textError || undefined} aria-describedby={fieldNotes(text)}
                onChange={(e) => onChange({ type: 'static', value: e.target.value })} className="min-h-11 bg-muted sm:min-h-9" />
            </FormField>
          )}
        </div>
      )}
    </div>
  );
}
