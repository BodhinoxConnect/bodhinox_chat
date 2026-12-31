'use client';

// v2.3-e: "If the SMS also fails, send an email": the second part of the backup form (fallback-rule.tsx). Drawn only while NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED is on.
// {{name}} in the subject and the text takes values[name]. A flow writes {{contact.name}} and the like: the server wants those as typed values, so here
// they are shown as they are and stored as {{v1}}, {{v2}}.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Braces, Settings } from 'lucide-react';

import { fieldNotes, FormField } from '@/components/settings/sms/template-form';
import { Button, buttonVariants } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useCan } from '@/hooks/use-can';
import { authFetch } from '@/lib/auth/client';
import type { MarketingSettings } from '@/lib/commerce/marketing-settings';
import { FALLBACK_EMAIL_LIMITS } from '@/lib/fallback/flag';
import type { FallbackEmailStep, FallbackValue } from '@/lib/fallback/rule';
import { cn } from '@/lib/utils';

const EMAIL_SETTINGS_PATH = '/settings?tab=shop-customers&section=marketing';
export type EmailPartName = 'subject' | 'text';
export const EMPTY_EMAIL: FallbackEmailStep = { channel: 'email', subject: '', text: '', values: {} };

/** A value that can be inserted: `name` is what stands in the text. */
export interface EmailSource { name: string; label: string; value: FallbackValue }
/** The fields of the parent and the workspace's own, each under a name of its own that people can read. */
export function emailSources(fields: readonly { value: string; label: string }[], custom: readonly { id: string; label: string; name: string }[]): EmailSource[] {
  const out: EmailSource[] = fields.map((f) => ({ name: f.value.slice(0, 40), label: f.label, value: { type: 'field', value: f.value } }));
  for (const f of custom) {
    const name = f.name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    out.push({ name: !name || out.some((s) => s.name === name) ? `field_${f.id.slice(0, 8)}` : name, label: f.label, value: { type: 'custom_field', value: f.id } });
  }
  return out;
}

const NAME = /\{\{\s*([A-Za-z0-9_]{1,40})\s*\}\}/g;
const FLOW_MARK = /\{\{\s*[^{}\s][^{}]*\}\}/g;
const namesIn = (text: string) => [...text.matchAll(NAME)].map((m) => m[1]);
const own = (email: FallbackEmailStep, name: string): FallbackValue | undefined => (Object.hasOwn(email.values, name) ? email.values[name] : undefined);
const flowMark = (v: FallbackValue | undefined) => (v?.type === 'static' && v.value.replace(FLOW_MARK, '') === '' ? v.value : null);

/** The text as it stands in its box. */
export const emailTextShown = (email: FallbackEmailStep, part: EmailPartName) => email[part].replace(NAME, (mark, name: string) => flowMark(own(email, name)) || mark);

/** The email with this text in a box, and the values that its texts use. `sources`: null in a flow. */
export function withEmailText(email: FallbackEmailStep, part: EmailPartName, typed: string, sources: readonly EmailSource[] | null): FallbackEmailStep {
  // The server refuses control characters, which nobody sees in a pasted text.
  const shown = { subject: emailTextShown(email, 'subject'), text: emailTextShown(email, 'text'), [part]: typed.replace(/[^\P{Cc}\n\t]/gu, '') };
  const values: Record<string, FallbackValue> = {};
  if (sources) {
    for (const name of namesIn(`${shown.subject}\n${shown.text}`)) {
      const value = own(email, name) ?? sources.find((s) => s.name === name)?.value;
      if (value) values[name] = value;
    }
    return { ...email, ...shown, values };
  }
  const kept = (name: string) => { const v = own(email, name); return v && !flowMark(v) ? v : undefined; };
  const names = new Map<string, string>();
  const store = (text: string) => text.replace(FLOW_MARK, (mark) => {
    const [plain] = namesIn(mark), value = plain && kept(plain);
    if (value) { values[plain] = value; return mark; }
    let name = names.get(mark);
    for (let n = 1; !name; n++) if (!kept(`v${n}`) && !Object.hasOwn(values, `v${n}`)) name = `v${n}`;
    names.set(mark, name);
    values[name] = { type: 'static', value: mark };
    return `{{${name}}}`;
  });
  return { ...email, subject: store(shown.subject), text: store(shown.text), values };
}

/** What is wrong with the subject or the text, as a key of Validation.flows; null for nothing. `usable`: whether a value may be used here. */
export function emailTextProblem(email: FallbackEmailStep, part: EmailPartName, usable: (value: FallbackValue) => boolean = () => true): string | null {
  const text = email[part].trim();
  if (!text) return part === 'subject' ? 'backupEmailNeedsSubject' : 'backupEmailNeedsText';
  if (text.length > FALLBACK_EMAIL_LIMITS[part]) return 'backupEmailTooLong';
  const fits = (name: string) => { const v = own(email, name); return !!v && usable(v); };
  return text.replace(NAME, '').includes('{{') || !namesIn(text).every(fits) ? 'backupEmailValue' : null;
}
/** The box that shows an error about a value: the one whose text uses it. */
export const emailErrorBox = (email: FallbackEmailStep | undefined, field: string): string => {
  const name = field.startsWith('email.values.') ? field.slice(13) : null;
  return name === null ? field : email && namesIn(email.subject).includes(name) ? 'email.subject' : 'email.text';
};

/** The sender of the workspace's emails; null until it is known. When it cannot be read the server says so at the save. */
function useEmailSender(): Pick<MarketingSettings, 'sender_name' | 'sender_address'> | null {
  const [sender, setSender] = useState<MarketingSettings | null>(null);
  useEffect(() => {
    let live = true;
    void authFetch('/api/commerce/marketing-settings', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as { settings?: MarketingSettings }).settings : null))
      .then((settings) => { if (live) setSender(settings ?? null); }, () => undefined);
    return () => { live = false; };
  }, []);
  return sender;
}

export function FallbackEmailPart({ email, onChange, afterSms, marketing, sources, customLoaded, said, valueText, renderPicker, disabled }: {
  email: FallbackEmailStep | undefined;
  /** undefined: switched off. */
  onChange: (email: FallbackEmailStep | undefined) => void;
  /** An SMS goes first. */
  afterSms: boolean;
  marketing: boolean;
  /** null in a flow, which has `renderPicker`. */
  sources: readonly EmailSource[] | null;
  customLoaded: boolean;
  /** What the server or the parent says about 'email', 'email.subject' or 'email.text'. */
  said: (field: string) => string | null;
  /** A value in the preview. */
  valueText: (value: FallbackValue, name: string) => string;
  renderPicker?: (id: string, insert: (mark: string) => void) => ReactNode;
  disabled?: boolean;
}) {
  const t = useTranslations('Sms.backup');
  const tv = useTranslations('Validation.flows');
  const id = useId();
  const admin = useCan('edit-settings');
  const sender = useEmailSender();
  const closed = sender !== null && !(sender.sender_name?.trim() && sender.sender_address?.trim());
  const wrong = said('email');
  const usable = (v: FallbackValue) => sources === null || v.type === 'static' || (v.type === 'custom_field' && !customLoaded)
    || sources.some((s) => s.value.type === v.type && 'value' in s.value && 'value' in v && s.value.value === v.value);
  const box = (part: EmailPartName) => {
    // An empty box is pointed out when somebody saves, the rest at once.
    const problem = email![part].trim() ? emailTextProblem(email!, part, usable) : null;
    return <EmailBox id={`${id}-${part}`} part={part} value={emailTextShown(email!, part)} used={email![part].trim().length} sources={sources} renderPicker={renderPicker} disabled={disabled}
      error={said(`email.${part}`) ?? (problem && tv(problem))} onChange={(typed) => onChange(withEmailText(email!, part, typed, sources))} />;
  };
  const filled = (text: string) => text.replace(NAME, (mark, name: string) => { const v = own(email!, name); return v ? valueText(v, name) : mark; });
  return (
    <div data-testid="backup-email" className="min-w-0 space-y-4 border-t border-border pt-4">
      <div data-backup-field="email">
        <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm font-medium text-foreground">
          <span className="min-w-0">{t(afterSms ? 'emailTitle' : 'emailTitleAlone')}</span>
          {/* Without a sender the part can still be taken out. */}
          <Switch checked={!!email} disabled={disabled || (closed && !email)} aria-describedby={`${id}-closed ${id}-error`} onCheckedChange={(on) => onChange(on ? EMPTY_EMAIL : undefined)} />
        </label>
        {closed && (
          <div id={`${id}-closed`} className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-1 text-sm text-muted-foreground">
            <p className="min-w-0 flex-[1_1_14rem]">{t(admin ? 'senderMissing' : 'senderMissingAsk')}</p>
            {admin && <Link href={EMAIL_SETTINGS_PATH} className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11 sm:min-h-8' })}><Settings aria-hidden />{t('openEmailSettings')}</Link>}
          </div>
        )}
        {wrong && !closed && <p id={`${id}-error`} role="alert" className="text-xs text-destructive">{wrong}</p>}
      </div>
      {email && !closed && (
        <>
          <p className="text-xs text-muted-foreground">{t(afterSms ? 'emailHint' : 'emailHintAlone')} {t(marketing ? 'emailMarketing' : 'emailService')}</p>
          {box('subject')}
          {box('text')}
          {Object.values(email.values).some((v) => v.type !== 'static' || flowMark(v)) && <p className="text-xs text-muted-foreground">{t('emailEmptyValue')}</p>}
          <div role="group" aria-label={t('emailPreview')} data-testid="email-preview" className="rounded-2xl border border-border bg-background p-4 text-[13px] leading-snug text-foreground [overflow-wrap:anywhere]">
            {sender?.sender_name && <p dir="auto" className="text-xs text-muted-foreground">{sender.sender_name}</p>}
            <p dir="auto" className="border-b border-border pb-3 font-semibold">{filled(email.subject).trim() || <span className="font-normal text-muted-foreground">{t('emailSubject')}</span>}</p>
            <p dir="auto" className="min-h-16 pt-3 whitespace-pre-wrap">{filled(email.text).trim() || <span className="text-muted-foreground">{t('emailText')}</span>}</p>
            {marketing && <p dir="auto" className="pt-4 text-xs whitespace-pre-wrap text-muted-foreground">{sender?.sender_address ? `${sender.sender_address}\n` : ''}<span className="underline">{t('unsubscribeLink')}</span></p>}
          </div>
        </>
      )}
    </div>
  );
}

const Picker = ({ render, id, onInsert }: { render: (id: string, insert: (mark: string) => void) => ReactNode; id: string; onInsert: (mark: string) => void }) => render(id, onInsert);

function EmailBox({ id, part, value, used, onChange, error, sources, renderPicker, disabled }: {
  id: string; part: EmailPartName; value: string; used: number; onChange: (typed: string) => void; error: string | null;
  sources: readonly EmailSource[] | null; renderPicker?: (id: string, insert: (mark: string) => void) => ReactNode; disabled?: boolean;
}) {
  const t = useTranslations('Sms.backup');
  const tc = useTranslations('Flows.builder.composer');
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const left = FALLBACK_EMAIL_LIMITS[part] - used;
  /** At the cursor, which then stands behind it. */
  const insert = (mark: string) => {
    const from = ref.current?.selectionStart ?? value.length, to = ref.current?.selectionEnd ?? from;
    onChange(value.slice(0, from) + mark + value.slice(to));
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(from + mark.length, from + mark.length); });
  };
  const box = { id, ref, value, disabled, autoComplete: 'off', 'aria-invalid': !!error || undefined, 'aria-describedby': `${fieldNotes(id)} ${id}-count`, onChange: (e: { target: { value: string } }) => onChange(e.target.value) };
  return (
    <div className="space-y-1.5">
      <div data-backup-field={`email.${part}`}>
        <FormField id={id} label={t(part === 'subject' ? 'emailSubject' : 'emailText')} error={error}>
          {part === 'subject' ? <Input {...box} className="min-h-11 bg-muted sm:min-h-9" /> : <Textarea {...box} rows={5} className="min-h-28 bg-muted" />}
        </FormField>
      </div>
      <div className="flex min-h-6 items-center justify-between gap-3">
        {disabled ? <span /> : renderPicker ? <Picker render={renderPicker} id={`${id}-value`} onInsert={insert} /> : (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button type="button" variant="secondary" size="sm" className="min-h-11 sm:min-h-8" aria-label={t(part === 'subject' ? 'insertInSubject' : 'insertInText')} />}>
              <Braces aria-hidden />{t('insertValue')}
            </DropdownMenuTrigger>
            <DropdownMenuContent finalFocus={ref} className="max-h-72 w-auto max-w-[calc(100vw-2rem)] overflow-y-auto">
              {sources?.map((s) => <DropdownMenuItem key={s.name} onClick={() => insert(`{{${s.name}}}`)}>{s.label}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <span id={`${id}-count`} className={cn('text-end text-xs tabular-nums', left < 0 ? 'text-destructive' : 'text-muted-foreground')}>{tc('charactersLeft', { count: left })}</span>
      </div>
    </div>
  );
}
