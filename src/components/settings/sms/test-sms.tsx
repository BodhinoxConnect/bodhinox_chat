'use client';

// One real SMS to a typed number, followed on the same screen until it is delivered, failed or unclear. After an unclear result, or when our
// own server gave no answer, the window offers no second send: the SMS may already be on the phone.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { CircleAlert, CircleCheck, CircleX, Loader2, Send } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { smsParts } from '@/lib/sms/parts';
import { indianMobile, renderSms, SmsRenderError, SMS_ALPHANUMERIC_MAX } from '@/lib/sms/render';
import type { SmsMessageDto } from '@/lib/sms/send';
import type { SmsTemplateDto } from '@/lib/sms/templates';
import { SettingsSheetFooter } from '../settings-row';
import { callSms, followSms, smsMoving, useSmsErrorText } from './sms-client';
import { fieldNotes, FormField } from './template-form';

export const NEEDS_REVIEW_PATH = '/settings?tab=needs-review';

/** 'lost': no usable answer to the send itself. 'timeout': still moving when the screen stopped asking. */
export interface TestProgress { phase: 'following' | 'settled' | 'timeout' | 'lost'; message: SmsMessageDto | null }

/** A refusal means nothing was queued; no answer, or a server error, may have come after the SMS was queued. */
export const sendIsLost = (status: number) => status === 0 || status >= 500;

/** Another test only once the first one has a certain end. */
export const mayTestAgain = ({ phase, message }: TestProgress) => phase === 'settled' && !!message && message.status !== 'unclear' && !smsMoving(message.status);

export interface TestRun {
  signal: AbortSignal;
  /** True while the POST runs: closing now would hide an SMS that is already paid for. */
  onSending: (sending: boolean) => void;
  onProgress: (progress: TestProgress) => void;
  onRefused: (code: string, variable: string | null) => void;
}
/** One test from the send to its end; nothing more is asked or shown once `signal` is aborted. */
export async function runTest(body: { template_id: string; to: string; values: Record<string, string> }, { signal, onSending, onProgress, onRefused }: TestRun, wait?: (ms: number) => Promise<void>) {
  onSending(true);
  const answer = await callSms<{ message_id: string }>('test', 'POST', body);
  onSending(false);
  if (signal.aborted) return;
  if (!answer.ok) {
    if (sendIsLost(answer.status)) onProgress({ phase: 'lost', message: null });
    else onRefused(answer.code, answer.variable);
    return;
  }
  let message: SmsMessageDto | null = null;
  onProgress({ phase: 'following', message });
  const end = await followSms(answer.data.message_id, (next) => { message = next; onProgress({ phase: 'following', message }); }, signal, wait);
  if (end !== 'stopped') onProgress({ phase: end, message });
}

/** The window's onOpenChange: Cancel, X, Escape and a click outside do nothing while the POST runs. */
export const closeUnlessSending = (sending: { readonly current: boolean }, close: () => void) => (open: boolean) => { if (!open && !sending.current) close(); };

export function TestSms({ template, onClose, onSending }: { template: SmsTemplateDto; onClose: () => void; onSending: (sending: boolean) => void }) {
  const t = useTranslations('Sms.test');
  const errorText = useSmsErrorText();
  const [to, setTo] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<{ code: string; variable: string | null } | null>(null);
  const [progress, setProgress] = useState<TestProgress | null>(null);
  const follow = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => () => follow.current?.abort(), []);

  let text: string | null = null;
  let problem: SmsRenderError | null = null;
  try { text = renderSms(template, values); } catch (error) { if (error instanceof SmsRenderError) problem = error; else throw error; }

  const refuse = (code: string, variable: string | null) => {
    setRefusal({ code, variable });
    requestAnimationFrame(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
  };
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!indianMobile(to)) return refuse('invalid_phone', null);
    if (problem) return refuse(problem.code, problem.variable);
    setRefusal(null);
    const controller = new AbortController();
    follow.current = controller;
    await runTest({ template_id: template.id, to, values }, {
      signal: controller.signal, onSending: (sending) => { setBusy(sending); onSending(sending); }, onProgress: setProgress, onRefused: refuse,
    });
  };

  const badPhone = refusal?.code === 'invalid_phone';
  const badVariable = template.variables.find((v) => v.name === refusal?.variable);
  return (
    <>
      <SheetHeader>
        <SheetTitle>{t('title')}</SheetTitle>
        <SheetDescription>{t('intro', { name: template.name, sender: template.sender_header })}</SheetDescription>
      </SheetHeader>
      {progress ? (
        <>
          <div className="px-4"><TestResult progress={progress} /></div>
          <SettingsSheetFooter flush>
            {mayTestAgain(progress) && <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => setProgress(null)}>{t('again')}</Button>}
            <Button type="button" className="min-h-11 sm:min-h-9" onClick={onClose}>{t('close')}</Button>
          </SettingsSheetFooter>
        </>
      ) : (
        <form ref={form} noValidate className="contents" onSubmit={(event) => void send(event)}>
          <div className="space-y-5 px-4">
            <FormField id="sms-test-to" label={t('to')} hint={t('toHint')} error={badPhone ? errorText('invalid_phone') : null}>
              <Input id="sms-test-to" type="tel" autoComplete="tel" value={to} maxLength={30} placeholder="98765 43210" disabled={busy} aria-invalid={badPhone || undefined}
                aria-describedby={fieldNotes('sms-test-to')} onChange={(e) => setTo(e.target.value)} />
            </FormField>
            {template.variables.map((variable, i) => {
              const id = `sms-test-var-${i}`;
              const bad = badVariable === variable;
              return (
                <FormField key={variable.name} id={id} label={variable.name} hint={t(`hints.${variable.tag}`, { host: template.url_host ?? '', max: SMS_ALPHANUMERIC_MAX })}
                  error={bad ? errorText(refusal!.code) : null}>
                  <Input id={id} value={Object.hasOwn(values, variable.name) ? values[variable.name] : ''} autoComplete="off" maxLength={500} disabled={busy} aria-invalid={bad || undefined} aria-describedby={fieldNotes(id)}
                    onChange={(e) => { const { value } = e.target; setValues((all) => ({ ...all, [variable.name]: value })); }} />
                </FormField>
              );
            })}
            {refusal && !badPhone && !badVariable && <p role="alert" className="text-sm text-destructive">{errorText(refusal.code, refusal.variable)}</p>}
            <div className="space-y-1 rounded-group border border-separator bg-grouped-surface px-4 py-3">
              <p className="text-xs text-muted-foreground">{text === null ? t('previewWaiting') : t('preview', { parts: smsParts(text).parts })}</p>
              <p className="whitespace-pre-wrap break-words text-sm text-foreground">{text ?? template.body}</p>
            </div>
            <p className="text-xs text-muted-foreground">{t('cost')}</p>
          </div>
          <SettingsSheetFooter cancel flush>
            <Button type="submit" className="min-h-11 sm:min-h-9" disabled={busy}>
              {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Send className="size-4" aria-hidden />}{t('send')}
            </Button>
          </SettingsSheetFooter>
        </form>
      )}
    </>
  );
}

/** Where the test stands, in plain words; read out as it changes. */
export function TestResult({ progress: { phase, message } }: { progress: TestProgress }) {
  const t = useTranslations('Sms.test');
  const reasons = useTranslations('Sms.reasons');
  const status = message?.status ?? 'queued';
  const unsure = phase === 'lost' || status === 'unclear';
  const waiting = phase === 'following' && smsMoving(status);
  const Icon = waiting ? Loader2 : status === 'delivered' ? CircleCheck : unsure || phase === 'timeout' ? CircleAlert : CircleX;
  const [title, body] = phase === 'lost' ? [t('lostTitle'), t('lostText')]
    : phase === 'timeout' ? [t('timeoutTitle'), t(status === 'accepted' ? 'timeoutAccepted' : 'timeoutQueued')]
      : [t(`states.${status}`), status === 'unclear' ? t('unclearText') : message?.reason_code && reasons.has(message.reason_code) ? reasons(message.reason_code)
        : status === 'delivered' ? null : t(`stateTexts.${status}`)];
  return (
    <div role="status" data-testid="sms-test-result" data-state={phase === 'following' || phase === 'settled' ? status : phase} className="space-y-3">
      <div className="flex items-start gap-3">
        <Icon aria-hidden className={`mt-0.5 size-5 shrink-0 ${waiting ? 'animate-spin text-muted-foreground' : status === 'delivered' ? 'text-emerald-600 dark:text-emerald-400'
          : unsure || phase === 'timeout' ? 'text-amber-600 dark:text-amber-400' : 'text-destructive'}`} />
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-semibold text-foreground">{title}</p>
          {body && <p className="text-sm text-muted-foreground">{body}</p>}
          {unsure && <p className="text-sm font-semibold text-foreground">{t('doNotResend')}</p>}
        </div>
      </div>
      {status === 'unclear' && <Link href={NEEDS_REVIEW_PATH} className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11 sm:min-h-8' })}>{t('openReview')}</Link>}
    </div>
  );
}
