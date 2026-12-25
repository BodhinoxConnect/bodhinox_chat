'use client';

/**
 * A website chat widget's Pre-chat form tab (v1.2-w5): what a visitor is asked before or after the
 * first message, the consent wording, the WhatsApp offers box and the starter questions. The whole form
 * is saved at once (PATCH prechat_form); the server checks it again, sets the consent version and keeps
 * the earlier wordings.
 */
import { useEffect, useState } from 'react';
import { Loader2, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import {
  CONSENT_TEXT_MAX, FIELD_MODES, MAX_QUESTIONS, MAX_STARTERS, OPT_IN_TEXT_MAX, parsePrechatForm, parsePrechatInput, POLICY_URL_MAX,
  PRECHAT_FIELDS, PRECHAT_MODES, QUESTION_LABEL_MAX, STARTER_MAX, type FieldMode, type PrechatForm, type PrechatInput, type PrechatMode,
} from '@/lib/webchat/prechat';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup } from '../settings-row';
import { savePrechatForm } from './webchat-actions';
import { WidgetPreview } from './widget-preview';
import type { WidgetTabProps } from './widget-tabs';

interface TextField { id: string; name: string }

const inputOf = ({ mode, fields, questions, consent, whatsapp_opt_in, starters }: PrechatForm): PrechatInput => ({
  mode, fields, questions, consent: { enabled: consent.enabled, text: consent.text, policy_url: consent.policy_url }, whatsapp_opt_in, starters,
});

/** What is sent: blank starters and an empty policy link left out, and no offers box without a phone field. */
export function formToSave(form: PrechatInput): PrechatInput {
  return {
    ...form,
    consent: { ...form.consent, policy_url: form.consent.policy_url?.trim() || null },
    whatsapp_opt_in: { ...form.whatsapp_opt_in, enabled: form.whatsapp_opt_in.enabled && form.fields.phone !== 'off' },
    starters: form.starters.map((s) => s.trim()).filter(Boolean),
  };
}

const ROW = cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-14 items-center gap-3 px-4 py-3');

export function FormTab({ widget, canEdit, onSaved, available = true }: WidgetTabProps) {
  const t = useTranslations('Webchat.settings.form');
  const tSettings = useTranslations('Webchat.settings');
  const tErrors = useTranslations('Webchat.errors');
  const stored = parsePrechatForm(widget.prechat_form);
  const [form, setForm] = useState<PrechatInput>(() => inputOf(stored));
  const [textFields, setTextFields] = useState<TextField[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    authFetch('/api/custom-fields', { cache: 'no-store' })
      .then(async (res) => (res.ok ? (await res.json()) as { fields?: { id: string; field_name: string; field_type: string }[] } : null))
      .then((body) => {
        if (!cancelled) setTextFields((body?.fields ?? []).filter((f) => f.field_type === 'text').map((f) => ({ id: f.id, name: f.field_name })));
      })
      .catch(() => { if (!cancelled) setTextFields([]); });
    return () => { cancelled = true; };
  }, []);

  const change = (next: Partial<PrechatInput>) => { setForm((current) => ({ ...current, ...next })); setProblem(null); };
  const changeQuestion = (id: string, next: Partial<PrechatInput['questions'][number]>) =>
    change({ questions: form.questions.map((q) => (q.id === id ? { ...q, ...next } : q)) });
  const addQuestion = () => {
    const id = ['q1', 'q2', 'q3', 'q4', 'q5'].find((candidate) => !form.questions.some((q) => q.id === candidate));
    if (id) change({ questions: [...form.questions, { id, label: '', field_id: '', required: false }] });
  };

  const locked = !canEdit || saving;
  const asksPhone = form.fields.phone !== 'off';
  const next = formToSave(form);
  const dirty = JSON.stringify(next) !== JSON.stringify(inputOf(stored));

  const save = async () => {
    const checked = parsePrechatInput(next);
    if (!checked) { setProblem(t('invalid')); return; }
    setSaving(true);
    const result = await savePrechatForm(authFetch, widget.id, checked);
    setSaving(false);
    if (!result.ok) {
      const message = result.key === 'invalid_request' ? t('invalid') : tErrors(result.key);
      setProblem(message);
      toast.error(message);
      return;
    }
    setForm(inputOf(parsePrechatForm(result.value.prechat_form)));
    onSaved(result.value);
    toast.success(tSettings('saved'));
  };

  return (
    <div className="space-y-10" data-testid="webchat-form-tab">
      <SettingsGroup title={t('whenTitle')} footer={t('whenHint')}>
        <SettingsBlock className="space-y-2">
          <label htmlFor="webchat-form-mode" className="text-sm font-medium text-foreground">{t('whenLabel')}</label>
          <OptionSelect id="webchat-form-mode" value={form.mode} disabled={locked} onValueChange={(mode) => change({ mode: mode as PrechatMode })}
            options={PRECHAT_MODES.map((mode) => ({ value: mode, label: t(`mode.${mode}`) }))} />
        </SettingsBlock>
      </SettingsGroup>

      <SettingsGroup title={t('detailsTitle')} footer={t('detailsHint')}>
        {PRECHAT_FIELDS.map((field) => (
          <div key={field} className={ROW}>
            <span id={`webchat-form-${field}`} className="min-w-0 flex-1 text-sm font-medium text-foreground">{t(`field.${field}`)}</span>
            <OptionSelect fit value={form.fields[field]} disabled={locked} aria-labelledby={`webchat-form-${field}`}
              onValueChange={(mode) => change({ fields: { ...form.fields, [field]: mode as FieldMode } })}
              options={FIELD_MODES.map((mode) => ({ value: mode, label: t(`fieldMode.${mode}`) }))} />
          </div>
        ))}
      </SettingsGroup>

      <SettingsGroup title={t('questionsTitle')} footer={t('questionsHint', { max: MAX_QUESTIONS })}
        action={canEdit && form.questions.length < MAX_QUESTIONS ? (
          <Button type="button" size="sm" variant="ghost" disabled={saving || !textFields?.length} onClick={addQuestion}>
            <Plus className="size-4" aria-hidden />{t('addQuestion')}
          </Button>
        ) : undefined}>
        {form.questions.length === 0 && (
          <SettingsBlock>
            <p className="text-sm text-muted-foreground">{textFields && !textFields.length ? t('noTextFields') : t('noQuestions')}</p>
          </SettingsBlock>
        )}
        {form.questions.map((q, index) => {
          const free = (textFields ?? []).filter((f) => f.id === q.field_id || !form.questions.some((other) => other.field_id === f.id));
          return (
            <div key={q.id} className={cn(SETTINGS_ROW_HAIRLINE, 'space-y-3 px-4 py-3')} data-testid="webchat-form-question">
              <div className="flex gap-2">
                <Input value={q.label} maxLength={QUESTION_LABEL_MAX} disabled={locked} aria-label={t('questionLabel', { number: index + 1 })}
                  placeholder={t('questionPlaceholder')} onChange={(event) => changeQuestion(q.id, { label: event.target.value })} />
                {canEdit && (
                  <Button type="button" variant="ghost" size="icon" aria-label={t('removeQuestion', { number: index + 1 })} disabled={saving}
                    onClick={() => change({ questions: form.questions.filter((other) => other.id !== q.id) })}>
                    <X className="size-4" aria-hidden />
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-48 flex-1">
                  <OptionSelect value={free.some((f) => f.id === q.field_id) ? q.field_id : ''} disabled={locked}
                    aria-label={t('questionField', { number: index + 1 })} placeholder={t('chooseField')}
                    onValueChange={(field_id) => changeQuestion(q.id, { field_id })}
                    options={[{ value: '', label: t('chooseField') }, ...free.map((f) => ({ value: f.id, label: f.name }))]} />
                </div>
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <Switch checked={q.required} disabled={locked} aria-label={t('questionRequired', { number: index + 1 })}
                    onCheckedChange={(required) => changeQuestion(q.id, { required })} />
                  {t('fieldMode.required')}
                </label>
              </div>
            </div>
          );
        })}
      </SettingsGroup>

      <SettingsGroup title={t('consentTitle')} footer={t('consentHint')}>
        <div className={ROW}>
          <p className="min-w-0 flex-1 text-sm font-medium text-foreground">{t('consentEnabled')}</p>
          <Switch checked={form.consent.enabled} disabled={locked} aria-label={t('consentEnabled')} data-testid="webchat-form-consent"
            onCheckedChange={(enabled) => change({ consent: { ...form.consent, enabled, text: form.consent.text || (enabled ? t('consentDefault') : '') } })} />
        </div>
        {form.consent.enabled && (
          <SettingsBlock className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="webchat-form-consent-text" className="text-sm font-medium text-foreground">{t('consentText')}</label>
              <Textarea id="webchat-form-consent-text" rows={3} value={form.consent.text} maxLength={CONSENT_TEXT_MAX} disabled={locked}
                onChange={(event) => change({ consent: { ...form.consent, text: event.target.value } })} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="webchat-form-policy" className="text-sm font-medium text-foreground">{t('policyUrl')}</label>
              <Input id="webchat-form-policy" type="url" value={form.consent.policy_url ?? ''} maxLength={POLICY_URL_MAX} disabled={locked}
                placeholder="https://example.com/privacy"
                onChange={(event) => change({ consent: { ...form.consent, policy_url: event.target.value } })} />
            </div>
            {stored.consent.version && <p className="text-xs text-muted-foreground">{t('consentVersion', { version: stored.consent.version })}</p>}
          </SettingsBlock>
        )}
      </SettingsGroup>

      <SettingsGroup title={t('optInTitle')} footer={t('optInHint')}>
        <div className={ROW}>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">{t('optInEnabled')}</p>
            {!asksPhone && <p className="text-xs text-muted-foreground">{t('optInNeedsPhone')}</p>}
          </div>
          <Switch checked={form.whatsapp_opt_in.enabled && asksPhone} disabled={locked || !asksPhone} aria-label={t('optInEnabled')}
            onCheckedChange={(enabled) => change({ whatsapp_opt_in: { enabled, text: form.whatsapp_opt_in.text || (enabled ? t('whatsappOptInDefault') : '') } })} />
        </div>
        {form.whatsapp_opt_in.enabled && asksPhone && (
          <SettingsBlock className="space-y-1.5">
            <label htmlFor="webchat-form-optin-text" className="text-sm font-medium text-foreground">{t('optInText')}</label>
            <Textarea id="webchat-form-optin-text" rows={2} value={form.whatsapp_opt_in.text} maxLength={OPT_IN_TEXT_MAX} disabled={locked}
              onChange={(event) => change({ whatsapp_opt_in: { ...form.whatsapp_opt_in, text: event.target.value } })} />
          </SettingsBlock>
        )}
      </SettingsGroup>

      <SettingsGroup title={t('startersTitle')} footer={t('startersHint', { max: MAX_STARTERS })}
        action={canEdit && form.starters.length < MAX_STARTERS ? (
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => change({ starters: [...form.starters, ''] })}>
            <Plus className="size-4" aria-hidden />{t('addStarter')}
          </Button>
        ) : undefined}>
        <SettingsBlock className="space-y-2">
          {form.starters.length === 0 && <p className="text-sm text-muted-foreground">{t('noStarters')}</p>}
          {form.starters.map((starter, index) => (
            <div key={index} className="flex gap-2">
              <Input value={starter} maxLength={STARTER_MAX} disabled={locked} aria-label={t('starterLabel', { number: index + 1 })}
                placeholder={t('starterPlaceholder')}
                onChange={(event) => change({ starters: form.starters.map((s, i) => (i === index ? event.target.value : s)) })} />
              {canEdit && (
                <Button type="button" variant="ghost" size="icon" aria-label={t('removeStarter', { number: index + 1 })} disabled={saving}
                  onClick={() => change({ starters: form.starters.filter((_, i) => i !== index) })}>
                  <X className="size-4" aria-hidden />
                </Button>
              )}
            </div>
          ))}
        </SettingsBlock>
      </SettingsGroup>

      {problem && <p role="alert" className="text-sm text-destructive" data-testid="webchat-form-problem">{problem}</p>}
      {canEdit && (
        <div className="flex justify-end">
          <Button type="button" onClick={() => void save()} disabled={!dirty || saving} data-testid="webchat-form-save">
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {tSettings('save')}
          </Button>
        </div>
      )}

      {/* A save reloads the frame, so it shows the saved form. */}
      <WidgetPreview key={widget.updated_at} publicKey={widget.public_key} enabled={widget.enabled} available={available} />
    </div>
  );
}
