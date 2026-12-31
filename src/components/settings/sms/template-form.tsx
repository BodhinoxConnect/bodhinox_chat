'use client';

// One DLT template: the approved text is pasted as it is; each mark in it gets a name, and a tag where the text has none.
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { SMS_BODY_MAX } from '@/lib/sms/config';
import { smsParts } from '@/lib/sms/parts';
import type { SmsSenderDto, SmsTemplateDto } from '@/lib/sms/templates';
import { SMS_CATEGORIES, SMS_TAGS, type SmsCategory, type SmsTag } from '@/lib/sms/types';
import { SettingsSheetFooter } from '../settings-row';
import { useSmsChange } from './sms-client';
import { draftBody, draftProblems, draftText, draftVariables, MAX_VARIABLES, needsHost, toDraft, withBody, type TemplateDraft } from './template-draft';

/** A label, its control, a hint and an error; the control names them with aria-describedby={fieldNotes(id)}. */
export function FormField({ id, label, hint, error, children }: { id: string; label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
      {error && <p id={`${id}-error`} role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
export const fieldNotes = (id: string) => `${id}-hint ${id}-error`;

export function TemplateForm({ template, senders, onSaved }: { template: SmsTemplateDto | null; senders: SmsSenderDto[]; onSaved: () => void }) {
  const t = useTranslations('Sms.form');
  const tt = useTranslations('Sms.templates');
  const tags = useTranslations('Sms.tags');
  const { busy, change } = useSmsChange();
  const [draft, setDraft] = useState(() => toDraft(template));
  const [tried, setTried] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const set = (next: Partial<TemplateDraft>) => setDraft((d) => ({ ...d, ...next }));

  const problems = draftProblems(draft);
  /** An empty field is pointed out only after Save. */
  const error = (field: string) => {
    const problem = problems[field];
    return problem && (tried || problem !== 'required') ? t(`problems.${problem}`, { max: problem === 'too_many' ? MAX_VARIABLES : SMS_BODY_MAX }) : null;
  };
  const size = smsParts(draftText(draft));
  const variables = draftVariables(draft);
  const setVariable = (index: number, next: { name?: string; tag?: SmsTag }) =>
    set({ variables: variables.map(({ name, tag }, i) => (i === index ? { name, tag, ...next } : { name, tag })) });
  const promotional = draft.category === 'promotional';
  const usable = senders.filter((s) => !s.archived_at && (s.use === 'promotional') === promotional);
  const setCategory = (category: SmsCategory) => {
    const sender = senders.find((s) => s.id === draft.senderId);
    set({ category, ...(sender && (sender.use === 'promotional') !== (category === 'promotional') ? { senderId: '' } : {}) });
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (Object.keys(problems).length) {
      setTried(true);
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    if (!(await change(template ? `templates/${template.id}` : 'templates', template ? 'PUT' : 'POST', draftBody(draft)))) return;
    toast.success(t('saved'));
    onSaved();
  };

  return (
    <form ref={form} noValidate className="contents" onSubmit={(event) => void save(event)}>
      <SheetHeader>
        <SheetTitle>{t(template ? 'editTitle' : 'newTitle')}</SheetTitle>
        <SheetDescription>{t('intro')}</SheetDescription>
      </SheetHeader>
      <div className="space-y-5 px-4">
        <FormField id="sms-t-name" label={t('name')} hint={t('nameHint')} error={error('name')}>
          <Input id="sms-t-name" value={draft.name} maxLength={100} autoComplete="off" aria-invalid={!!error('name') || undefined} aria-describedby={fieldNotes('sms-t-name')}
            onChange={(e) => set({ name: e.target.value })} />
        </FormField>
        <FormField id="sms-t-body" label={t('body')} error={error('body')} hint={<>
          <strong className="block font-medium text-foreground">{t('mustEqual')}</strong>
          <span className="block">{t('marksHint', { mark: '{#numeric#}' })}</span>
          <span className="block" data-testid="sms-size">{t(size.unicode ? 'sizeUnicode' : 'sizePlain', { length: size.length, parts: size.parts })}</span>
          {template && draftText(draft) !== template.body && <span className="block">{t('testAgain')}</span>}
        </>}>
          <Textarea id="sms-t-body" rows={5} value={draft.body} aria-invalid={!!error('body') || undefined} aria-describedby={fieldNotes('sms-t-body')}
            onChange={(e) => { const { value } = e.target; setDraft((d) => withBody(d, value)); }} />
        </FormField>
        {variables.length > 0 && variables.length <= MAX_VARIABLES && (
          <fieldset className="space-y-3">
            <legend className="text-sm font-medium text-foreground">{t('variables')}</legend>
            <p className="text-xs text-muted-foreground">{t('variablesHint')}</p>
            {variables.map((variable, i) => (
              <div key={i} className="grid gap-3 sm:grid-cols-2">
                <FormField id={`sms-t-var-${i}`} label={t('variableName', { number: i + 1 })} error={error(`var-${i}`)}>
                  <Input id={`sms-t-var-${i}`} value={variable.name} maxLength={40} autoComplete="off" aria-invalid={!!error(`var-${i}`) || undefined}
                    aria-describedby={`sms-t-var-${i}-error`} onChange={(e) => setVariable(i, { name: e.target.value })} />
                </FormField>
                <FormField id={`sms-t-tag-${i}`} label={t('variableTag', { number: i + 1 })} error={error(`tag-${i}`)}>
                  <OptionSelect id={`sms-t-tag-${i}`} value={variable.tag} disabled={variable.fixed} invalid={!!error(`tag-${i}`)} placeholder={t('chooseTag')}
                    onValueChange={(tag) => setVariable(i, { tag: tag as SmsTag })} options={SMS_TAGS.map((tag) => ({ value: tag, label: `${tags(tag)} (#${tag}#)` }))} />
                </FormField>
              </div>
            ))}
          </fieldset>
        )}
        {needsHost(draft) && (
          <FormField id="sms-t-host" label={t('host')} hint={t('hostHint')} error={error('host')}>
            <Input id="sms-t-host" value={draft.host} placeholder="example.com" spellCheck={false} autoCapitalize="none" autoComplete="off" maxLength={253}
              aria-invalid={!!error('host') || undefined} aria-describedby={fieldNotes('sms-t-host')} onChange={(e) => set({ host: e.target.value })} />
          </FormField>
        )}
        <FormField id="sms-t-dlt" label={t('dltId')} hint={t('dltIdHint')} error={error('dltId')}>
          <Input id="sms-t-dlt" value={draft.dltId} inputMode="numeric" autoComplete="off" maxLength={40} aria-invalid={!!error('dltId') || undefined}
            aria-describedby={fieldNotes('sms-t-dlt')} onChange={(e) => set({ dltId: e.target.value })} />
        </FormField>
        <FormField id="sms-t-category" label={t('category')} hint={t('categoryHint')}>
          <OptionSelect id="sms-t-category" value={draft.category} onValueChange={(v) => setCategory(v as SmsCategory)}
            options={SMS_CATEGORIES.map((value) => ({ value, label: tt(`categories.${value}`) }))} />
        </FormField>
        <FormField id="sms-t-sender" label={t('sender')} hint={usable.length ? undefined : t(promotional ? 'noPromotionalSender' : 'noServiceSender')} error={error('sender')}>
          <OptionSelect id="sms-t-sender" value={draft.senderId} invalid={!!error('sender')} disabled={!usable.length} placeholder={t('chooseSender')}
            onValueChange={(senderId) => set({ senderId })} options={usable.map((s) => ({ value: s.id, label: s.header }))} />
        </FormField>
        {!promotional && (
          <div className="flex min-h-11 items-center justify-between gap-4">
            <div className="min-w-0">
              <p id="sms-t-code" className="text-sm font-medium text-foreground">{t('isCode')}</p>
              <p className="text-xs text-muted-foreground">{t('isCodeHint')}</p>
            </div>
            <Switch aria-labelledby="sms-t-code" checked={draft.isCode} onCheckedChange={(isCode) => set({ isCode })} />
          </div>
        )}
      </div>
      <SettingsSheetFooter cancel flush>
        <Button type="submit" className="min-h-11 sm:min-h-9" disabled={busy}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('save')}
        </Button>
      </SettingsSheetFooter>
    </form>
  );
}
