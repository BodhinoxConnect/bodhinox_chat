'use client';

/**
 * The pre-chat form (v1.2-w5): the fields, questions, consent and WhatsApp offers box the owner chose.
 * The owner's texts are shown as plain text. The consent boxes start empty and nothing is sent until
 * the visitor presses the button; the page's BodhinoxChat.identify() values only fill the inputs. The
 * hidden `website` field is a honeypot for bots.
 */
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ANSWER_MAX, EMAIL_MAX, httpsUrl, NAME_MAX, PHONE_MAX, PRECHAT_FIELDS, type PublicPrechat } from '@/lib/webchat/prechat';
import type { WidgetIdentity } from '@/lib/webchat/widget-protocol';
import { detailsBody, detailsErrors, type DetailsError, type DetailsValues } from './prechat-view';

export type DetailsOutcome = 'ok' | 'invalid' | 'consent' | 'failed';

export interface PrechatFormProps {
  prechat: PublicPrechat;
  prefill?: WidgetIdentity | null;
  onSubmit(body: Record<string, unknown>): Promise<DetailsOutcome>;
  /** "After" mode only: puts the form away without sending anything. */
  onDismiss?: () => void;
  /** Moves focus to the first field when it turns true (the chat window opened on this form). */
  focus?: boolean;
}

const INPUT = {
  name: { type: 'text', autoComplete: 'name', maxLength: NAME_MAX },
  email: { type: 'email', autoComplete: 'email', maxLength: EMAIL_MAX },
  phone: { type: 'tel', autoComplete: 'tel', maxLength: PHONE_MAX },
} as const;

const idOf = (field: string) => `webchat-details-${field}`;

export function PrechatForm({ prechat, prefill, onSubmit, onDismiss, focus }: PrechatFormProps) {
  const t = useTranslations('WebchatWidget');
  const form = useRef<HTMLFormElement>(null);
  const [typed, setTyped] = useState<DetailsValues>({});
  const [consent, setConsent] = useState(false);
  const [optIn, setOptIn] = useState(false);
  const [website, setWebsite] = useState('');
  const [errors, setErrors] = useState<Record<string, DetailsError>>({});
  const [failed, setFailed] = useState<DetailsOutcome | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (focus) form.current?.querySelector<HTMLElement>('input:not([tabindex="-1"])')?.focus();
  }, [focus]);

  const values: DetailsValues = { ...typed };
  for (const field of PRECHAT_FIELDS) values[field] = typed[field] ?? prefill?.[field] ?? '';

  const submit = async () => {
    if (busy) return;
    const problems = detailsErrors(prechat, values, consent);
    setErrors(problems);
    setFailed(null);
    const first = Object.keys(problems)[0];
    if (first) { form.current?.querySelector<HTMLElement>(`#${idOf(first)}`)?.focus(); return; }
    setBusy(true);
    const outcome = await onSubmit(detailsBody(prechat, values, consent, optIn, website));
    setBusy(false);
    if (outcome !== 'ok') setFailed(outcome);
  };

  const line = (field: string, label: string, required: boolean, props: ComponentProps<typeof Input>, hint?: string) => {
    const error = errors[field];
    const described = [hint ? `${idOf(field)}-hint` : '', error ? `${idOf(field)}-error` : ''].filter(Boolean).join(' ');
    return (
      <div key={field} className="space-y-1">
        <label htmlFor={idOf(field)} className="block text-sm font-medium break-words text-foreground">
          {label}{required && <span aria-hidden className="text-destructive"> *</span>}
        </label>
        <Input id={idOf(field)} value={values[field] ?? ''} aria-required={required || undefined} aria-invalid={error ? true : undefined}
          aria-describedby={described || undefined} className="h-10 text-[15px]"
          onChange={(event) => setTyped((current) => ({ ...current, [field]: event.target.value }))} {...props} />
        {hint && <p id={`${idOf(field)}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
        {error && <p id={`${idOf(field)}-error`} role="alert" className="text-xs text-destructive">{t(error)}</p>}
      </div>
    );
  };
  const box = (field: string, label: string, checked: boolean, change: (on: boolean) => void, required: boolean) => (
    <div className="flex items-start gap-2.5">
      <input type="checkbox" id={idOf(field)} checked={checked} aria-required={required || undefined} aria-invalid={errors[field] ? true : undefined}
        aria-describedby={errors[field] ? `${idOf(field)}-error` : undefined} onChange={(event) => change(event.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" />
      <label htmlFor={idOf(field)} className="min-w-0 text-sm leading-snug break-words whitespace-pre-line text-foreground">
        {label}{required && <span aria-hidden className="text-destructive"> *</span>}
      </label>
    </div>
  );

  const policy = httpsUrl(prechat.consent.policy_url);
  return (
    <form ref={form} noValidate aria-labelledby="webchat-details-title" className="relative space-y-4" data-testid="webchat-details"
      onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="space-y-1">
        <h2 id="webchat-details-title" className="text-base font-semibold text-foreground">{t('formTitle')}</h2>
        {prechat.mode === 'before' && <p className="text-sm text-muted-foreground">{t('formIntro')}</p>}
      </div>
      {PRECHAT_FIELDS.filter((field) => prechat.fields[field] !== 'off').map((field) =>
        line(field, t(`field.${field}`), prechat.fields[field] === 'required', INPUT[field], field === 'phone' ? t('phoneHint') : undefined))}
      {prechat.questions.map((q) => line(q.id, q.label, q.required, { type: 'text', maxLength: ANSWER_MAX, autoComplete: 'off' }))}
      {prechat.consent.enabled && (
        <div className="space-y-1">
          {box('consent', prechat.consent.text, consent, setConsent, true)}
          {policy && (
            <a href={policy} target="_blank" rel="noopener noreferrer nofollow"
              className="ml-6.5 inline-block text-sm text-foreground underline underline-offset-2 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              {t('policyLink')}<span className="sr-only"> {t('linkNewTab')}</span>
            </a>
          )}
          {errors.consent && <p id={`${idOf('consent')}-error`} role="alert" className="text-xs text-destructive">{t('consentRequired')}</p>}
        </div>
      )}
      {prechat.whatsapp_opt_in.enabled && box('offers', prechat.whatsapp_opt_in.text, optIn, setOptIn, false)}
      <input type="text" name="website" value={website} onChange={(event) => setWebsite(event.target.value)}
        tabIndex={-1} autoComplete="off" aria-hidden="true" className="absolute -left-[9999px] h-px w-px opacity-0" />
      {failed && (
        <p role="alert" className="text-sm text-destructive" data-testid="webchat-details-failed">
          {t(failed === 'consent' ? 'consentChanged' : failed === 'invalid' ? 'detailsInvalid' : 'detailsFailed')}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button type="submit" disabled={busy} aria-busy={busy || undefined} className="min-h-10 flex-1" data-testid="webchat-details-submit">
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {prechat.mode === 'before' ? t('startChat') : t('sendDetails')}
        </Button>
        {onDismiss && <Button type="button" variant="ghost" className="min-h-10" onClick={onDismiss}>{t('notNow')}</Button>}
      </div>
    </form>
  );
}
