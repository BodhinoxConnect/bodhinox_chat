'use client';

// "Auto-reply" of one lead form (Forms tab, AD_LEAD_FOLLOWUP_ENABLED): the approved template a new lead gets on WhatsApp,
// the number it goes out from, what each template variable shows, and the admin's confirmation that the form's wording says
// WhatsApp messages will follow. Without that confirmation the auto-reply can not be switched on (the server and the
// database check it too). Members who are not admins see the settings read-only.
import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { NumberSelect } from '@/components/settings/numbers/number-select';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import type { LeadFollowupRuleDto, LeadFollowupSettings } from '@/lib/meta-ads/lead-followup';
import { LEAD_FOLLOWUP_DAILY_LIMIT_MAX, LEAD_FOLLOWUP_DAILY_LIMIT_MIN } from '@/lib/meta-ads/lead-followup-queue';

export interface FollowupDraft {
  enabled: boolean;
  /** `${name}|${language}`, or ''. */
  templateKey: string;
  whatsappConfigId: string | null;
  variableMap: Record<string, string>;
  consentConfirmed: boolean;
}

type TemplateOption = LeadFollowupSettings['templates'][number];
const keyOf = (name: string, language: string | null) => `${name}|${language ?? ''}`;

export function toFollowupDraft(rule: LeadFollowupRuleDto | undefined): FollowupDraft {
  return {
    enabled: rule?.enabled ?? false,
    templateKey: rule ? keyOf(rule.templateName, rule.templateLanguage) : '',
    whatsappConfigId: rule?.whatsappConfigId ?? null,
    variableMap: rule?.variableMap ?? {},
    consentConfirmed: !!rule?.consentConfirmedAt,
  };
}

/** The typed daily limit, or null when it is not a whole number in range. */
export function parseDailyLimit(value: string): number | null {
  const limit = value.trim() ? Number(value) : NaN;
  return Number.isInteger(limit) && limit >= LEAD_FOLLOWUP_DAILY_LIMIT_MIN && limit <= LEAD_FOLLOWUP_DAILY_LIMIT_MAX ? limit : null;
}

/** The settings after a form's rule was saved (or removed: null), with the workspace's daily limit as the server answered it. */
export function withSavedRule(settings: LeadFollowupSettings, formId: string, rule: LeadFollowupRuleDto | null, dailyLimit?: number): LeadFollowupSettings {
  return {
    ...settings, dailyLimit: dailyLimit ?? settings.dailyLimit,
    rules: [...settings.rules.filter((r) => r.formId !== formId), ...(rule ? [rule] : [])],
  };
}

const indexes = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1));

export function LeadFollowupFields({ draft, templates, fields, numbers, disabled, onChange }: {
  draft: FollowupDraft;
  templates: TemplateOption[];
  fields: readonly string[];
  numbers: ReturnType<typeof useWhatsAppNumbers>['numbers'];
  disabled: boolean;
  onChange: (change: Partial<FollowupDraft>) => void;
}) {
  const t = useTranslations('Ads.forms.followup');
  // The same template can be stored for several WhatsApp Business accounts; it is one choice here.
  const options = [...new Set([...(draft.templateKey ? [draft.templateKey] : []), ...templates.map((tpl) => keyOf(tpl.name, tpl.language))])];
  const template = templates.find((tpl) => keyOf(tpl.name, tpl.language) === draft.templateKey);
  return (
    <div className="space-y-4">
      {templates.length === 0 && <p className="text-sm text-muted-foreground">{t('noTemplates')}</p>}
      <div className="space-y-1.5">
        <Label>{t('template')}</Label>
        <OptionSelect aria-label={t('template')} className="w-full" value={draft.templateKey} disabled={disabled}
          onValueChange={(templateKey) => onChange({ templateKey, variableMap: {} })}
          options={[{ value: '', label: t('chooseTemplate') }, ...options.map((key) => ({ value: key, label: key.split('|').filter(Boolean).join(' · ') }))]} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="lead-followup-number">{t('number')}</Label>
        <NumberSelect id="lead-followup-number" numbers={numbers} value={draft.whatsappConfigId} disabled={disabled}
          emptyLabel={t('defaultNumber')} onChange={(whatsappConfigId) => onChange({ whatsappConfigId })} />
      </div>
      {!!template?.variable_count && (
        <div className="space-y-2">
          <p className="text-sm font-medium text-foreground">{t('variables')}</p>
          {indexes(template.variable_count).map((n) => (
            <div key={n} className="flex items-center gap-2 text-sm">
              <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{`{{${n}}}`}</span>
              <OptionSelect aria-label={`{{${n}}}`} className="w-full" value={draft.variableMap[n] ?? ''} disabled={disabled}
                onValueChange={(field) => onChange({ variableMap: { ...draft.variableMap, [n]: field } })}
                options={[{ value: '', label: t('chooseField') }, ...fields.map((f) => ({ value: f, label: t(`fields.${f}`) }))]} />
            </div>
          ))}
          <p className="text-xs text-muted-foreground">{t('emptyValueHint')}</p>
        </div>
      )}
      <label className="flex items-start gap-2 text-sm text-foreground">
        <Checkbox className="mt-0.5" checked={draft.consentConfirmed} disabled={disabled} data-testid="lead-followup-consent"
          onCheckedChange={(checked) => onChange(checked === true ? { consentConfirmed: true } : { consentConfirmed: false, enabled: false })} />
        <span>{t('consent')}</span>
      </label>
      <div className="flex min-h-11 items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{t('enable')}</p>
          <p className="text-xs text-muted-foreground">{t('enableHint')}</p>
        </div>
        <Switch checked={draft.enabled} disabled={disabled || !draft.consentConfirmed} aria-label={t('enable')} data-testid="lead-followup-enable"
          onCheckedChange={(checked) => onChange({ enabled: checked === true })} />
      </div>
    </div>
  );
}

/** The PUT body of one form's rule. The daily limit goes along only when it was changed here, so saving a rule from a page
 * opened earlier never puts back a limit another admin has changed since. */
export function followupRequest(formId: string, draft: FollowupDraft, variableCount: number, dailyLimit: { shown: number; typed: number }) {
  const [templateName, templateLanguage] = draft.templateKey.split('|');
  return {
    formId, enabled: draft.enabled, templateName, templateLanguage: templateLanguage || null, whatsappConfigId: draft.whatsappConfigId,
    variableMap: Object.fromEntries(indexes(variableCount).map((n) => [n, draft.variableMap[n]])), consentConfirmed: draft.consentConfirmed,
    ...(dailyLimit.typed !== dailyLimit.shown && { dailyLimit: dailyLimit.typed }),
  };
}

/** One limit for every form of the workspace, saved with whichever form is open when it was changed. */
export function LeadFollowupDailyLimit({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (value: string) => void }) {
  const t = useTranslations('Ads.forms.followup');
  return (
    <div className="mt-4 space-y-1.5">
      <Label htmlFor="lead-followup-daily-limit">{t('dailyLimit')}</Label>
      <Input id="lead-followup-daily-limit" type="number" inputMode="numeric" min={LEAD_FOLLOWUP_DAILY_LIMIT_MIN} max={LEAD_FOLLOWUP_DAILY_LIMIT_MAX}
        step={1} className="w-32" value={value} disabled={disabled} aria-invalid={parseDailyLimit(value) === null}
        aria-describedby="lead-followup-daily-limit-hint" data-testid="lead-followup-daily-limit" onChange={(e) => onChange(e.target.value)} />
      <p id="lead-followup-daily-limit-hint" className="text-xs text-muted-foreground">{t('dailyLimitHint')}</p>
    </div>
  );
}

/** Mounted per form (keyed by its id), so the draft starts from that form's saved rule. */
export function LeadFollowupDialog({ form, settings, canManage, onClose, onChanged }: {
  form: { id: string; name: string | null };
  settings: LeadFollowupSettings;
  canManage: boolean;
  onClose: () => void;
  /** The saved rule, or null after it was removed, and the workspace's daily limit now in force. */
  onChanged: (formId: string, rule: LeadFollowupRuleDto | null, dailyLimit?: number) => void;
}) {
  const t = useTranslations('Ads.forms.followup');
  const confirm = useConfirm();
  const { numbers } = useWhatsAppNumbers();
  const saved = settings.rules.find((rule) => rule.formId === form.id);
  const [draft, setDraft] = useState(() => toFollowupDraft(saved));
  const [dailyLimit, setDailyLimit] = useState(String(settings.dailyLimit));
  const [busy, setBusy] = useState(false);
  const count = settings.templates.find((tpl) => keyOf(tpl.name, tpl.language) === draft.templateKey)?.variable_count ?? 0;
  const limit = parseDailyLimit(dailyLimit);
  const ready = !!draft.templateKey && indexes(count).every((n) => draft.variableMap[n]) && limit !== null;

  async function send(url: string, init: RequestInit): Promise<{ rule?: LeadFollowupRuleDto; dailyLimit?: number } | null> {
    setBusy(true);
    try {
      const res = await authFetch(url, init);
      const body = (await res.json().catch(() => ({}))) as { rule?: LeadFollowupRuleDto; dailyLimit?: number; message?: string };
      if (res.ok) return body;
      toast.error(body.message || t('saveFailed'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
    return null;
  }

  async function save() {
    if (limit === null) return;
    const body = await send('/api/meta-ads/leads/followup', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(followupRequest(form.id, draft, count, { shown: settings.dailyLimit, typed: limit })),
    });
    if (!body?.rule) return;
    toast.success(t('saved'));
    onChanged(form.id, body.rule, body.dailyLimit);
    onClose();
  }

  async function remove() {
    if (!(await confirm({ title: t('removeTitle'), body: t('removeBody'), confirmLabel: t('remove'), destructive: true }))) return;
    if (!(await send(`/api/meta-ads/leads/followup?formId=${encodeURIComponent(form.id)}`, { method: 'DELETE' }))) return;
    onChanged(form.id, null);
    onClose();
  }

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <SheetContent side="right" size="md" className="gap-0 p-0" data-testid="lead-followup-dialog">
        <SheetHeader className="border-b border-border/50 pr-12">
          <SheetTitle>{t('title', { form: form.name || form.id })}</SheetTitle>
          <SheetDescription>{t('description')}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <LeadFollowupFields draft={draft} templates={settings.templates} fields={settings.fields} numbers={numbers} disabled={!canManage || busy}
            onChange={(change) => setDraft((prev) => ({ ...prev, ...change }))} />
          <LeadFollowupDailyLimit value={dailyLimit} disabled={!canManage || busy} onChange={setDailyLimit} />
        </div>
        {canManage && (
          <SheetFooter className="flex-row justify-end border-t border-border/50">
            {saved && <Button type="button" variant="ghost" className="mr-auto text-destructive" disabled={busy} onClick={() => void remove()}>{t('remove')}</Button>}
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
            <Button type="button" disabled={busy || !ready} onClick={() => void save()}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t('save')}
            </Button>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
