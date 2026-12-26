'use client';

// v2.3-b: an SMS as the person sees it: the sender and the text in one bubble, and how many SMS it is billed as.
import { useTranslations } from 'next-intl';

import { SMS_TEMPLATE_KEY } from '@/lib/sms/config';
import { smsParts } from '@/lib/sms/parts';
import type { SmsVariable } from '@/lib/sms/types';
import type { SmsMapping, SmsMappings } from './sms-client';

const MARK = /\{#\s*[a-z]+\s*#\}/gi;
const fill = (template: { body: string; variables: SmsVariable[] }, value: (name: string) => string) => {
  let index = 0;
  return template.body.replace(MARK, () => value(template.variables[index++]?.name ?? ''));
};

export interface SmsSample {
  contact: { name?: string | null; phone?: string | null; email?: string | null } | null;
  customValues: ReadonlyMap<string, string>;
  csv?: Record<string, string>;
  /** Where a stop link leads, for its length. */
  origin: string;
}
/** What the sample person has for this mapping, without its fallback. */
export function sampleValue(m: SmsMapping, sample: SmsSample): string {
  if (m.type === 'stop_link') return `${sample.origin}/u/aB3dE5fG7h`;
  const own = m.type === 'static' ? m.value : m.type === 'custom_field' ? sample.customValues.get(m.value) : m.type === 'csv_column' ? sample.csv?.[m.value]
    : sample.contact?.[m.value as 'name' | 'phone' | 'email'];
  return own?.trim() ?? '';
}
/** The text for the sample person; a value that is not known shows as [variable]. */
export function sampleSmsText(template: { body: string; variables: SmsVariable[] }, mappings: SmsMappings, sample: SmsSample): string {
  const of = (m: SmsMapping | undefined): string => (m ? sampleValue(m, sample) || ('fallback' in m && m.fallback?.trim()) || '' : '');
  return fill(template, (name) => of(mappings[name]) || `[${name}]`);
}

/** A stored campaign's text: fixed values as they are, a value per person as {name}, {custom field}, {column} or {stop link}. */
export function storedSmsText(variables: Record<string, unknown> | undefined, labels: { customField: string; stopLink: string }): string {
  const template = variables?.[SMS_TEMPLATE_KEY] as { body?: unknown; variables?: SmsVariable[] } | undefined;
  if (typeof template?.body !== 'string') return '';
  return fill({ body: template.body, variables: template.variables ?? [] }, (name) => {
    const m = variables?.[name] as SmsMapping | undefined;
    return !m ? `{${name}}` : m.type === 'static' ? m.value : m.type === 'stop_link' ? `{${labels.stopLink}}` : `{${m.type === 'custom_field' ? labels.customField : m.value}}`;
  });
}

export function SmsPreview({ text, sender, emptyLabel }: { text: string | null; sender?: string; emptyLabel: string }) {
  const t = useTranslations('Campaigns.sms');
  const size = text ? smsParts(text) : null;
  return (
    <div className="mx-auto w-full max-w-[280px] rounded-[28px] border border-border bg-background p-4" data-testid="sms-preview">
      <p className="border-b border-border pb-3 text-center text-[13px] font-semibold text-foreground">{sender ?? t('previewSender')}</p>
      <div className="min-h-40 pt-4">
        {text ? (
          <p dir="auto" className="w-fit max-w-[92%] rounded-[18px] bg-muted px-3 py-2 text-[13px] leading-snug whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{text}</p>
        ) : <p className="px-4 pt-10 text-center text-xs text-muted-foreground">{emptyLabel}</p>}
      </div>
      {size && <p className="pt-3 text-center text-xs text-muted-foreground">{t('previewParts', { count: size.parts, length: size.length })}</p>}
    </div>
  );
}
