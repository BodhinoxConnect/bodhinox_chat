'use client';

// Under "Read contact details from call transcripts" on the AI page (v3.4-b): which contact fields the AI looks for, at most ten.
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { useCustomFields } from '@/components/contacts/contacts-client';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { InlineError } from '@/components/ui/inline-error';
import { cn } from '@/lib/utils';
import { CALL_DETAIL_FIELDS_MAX } from './features-view';
import { SUB_ROW } from './rewrite-settings';

const BUILT_IN = ['name', 'email', 'company'] as const;

export function CallDetailFields({ value, busy, onSave }: { value: string[]; busy: boolean; onSave: (fields: string[]) => Promise<boolean> }) {
  const t = useTranslations('AiStudio.callDetails');
  const tf = useTranslations('Contacts.redesign.fields');
  const { fields, loading, failed, reload } = useCustomFields();
  const [draft, setDraft] = useState(value);
  // A newly saved list replaces the draft (React's "adjust state when a prop changes").
  const [synced, setSynced] = useState(value);
  if (synced !== value) {
    setSynced(value);
    setDraft(value);
  }
  const options = [...BUILT_IN.map((key) => ({ key: key as string, label: tf(key) })), ...fields.map((f) => ({ key: `custom:${f.id}`, label: f.field_name }))];
  // A field that was deleted since does not count, once the fields are known.
  const chosen = loading || failed ? draft : draft.filter((key) => options.some((o) => o.key === key));
  const full = chosen.length >= CALL_DETAIL_FIELDS_MAX;
  const changed = chosen.length !== value.length || chosen.some((key) => !value.includes(key));
  return (
    <div className={cn(SUB_ROW, 'space-y-2')}>
      <p className="text-footnote text-muted-foreground">{t('needs')}</p>
      <fieldset className="min-w-0">
        <legend className="text-body font-medium">{t('fields')}</legend>
        <p className="text-footnote text-muted-foreground" aria-live="polite">
          {chosen.length ? t('count', { n: chosen.length, max: CALL_DETAIL_FIELDS_MAX }) : t('none')}
        </p>
        <div className="mt-1 grid gap-x-4 sm:grid-cols-2">
          {options.map(({ key, label }) => {
            const on = chosen.includes(key);
            return (
              <label key={key} className="flex min-h-11 min-w-0 items-center gap-2.5 text-subhead sm:min-h-8">
                <Checkbox checked={on} disabled={busy || (full && !on)} onCheckedChange={() => setDraft(on ? chosen.filter((x) => x !== key) : [...chosen, key])} />
                <span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {failed && <InlineError message={t('loadFailed')} onRetry={() => void reload()} />}
      <div className="flex justify-end">
        <Button size="sm" disabled={busy || !changed} onClick={() => void onSave(chosen)}>{t('save')}</Button>
      </div>
    </div>
  );
}
