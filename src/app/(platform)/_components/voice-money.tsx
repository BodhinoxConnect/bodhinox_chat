'use client';

// The fields the console's forms about the money of AI phone calls share: an amount typed in rupees (sent as whole
// paise) and a reason. Amounts are shown in rupees with both digits after the point.

import { useFormatter, useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { toMinor } from './console-model';

export const VOICE_REASON_MIN = 10;

/** Rupees for an amount in paise. */
export function useRupees() {
  const format = useFormatter();
  return (paise: number): string => format.number(paise / 100, { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Repeats what was typed as an amount, so that a slip shows before it is sent. */
export function RupeesField({ id, label, value, hint, onChange }: { id: string; label: string; value: string; hint?: string; onChange: (value: string) => void }) {
  const t = useTranslations('Platform.voice.money');
  const rupees = useRupees();
  const paise = toMinor(value);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} inputMode="decimal" autoComplete="off" value={value} aria-describedby={`${id}-hint`} onChange={(e) => onChange(e.target.value)} />
      <p id={`${id}-hint`} className="text-footnote text-muted-foreground">
        {paise === null ? t('amountHint') : t('amountReads', { amount: rupees(paise) })}{hint ? ` ${hint}` : ''}
      </p>
    </div>
  );
}

/** hint: said before the rest, also while the reason is too short. */
export function VoiceReasonField({ id, value, hint, onChange }: { id: string; value: string; hint?: string; onChange: (value: string) => void }) {
  const t = useTranslations('Platform.voice.money');
  const tt = useTranslations('Platform.tenant');
  const missing = VOICE_REASON_MIN - value.trim().length;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{t('reason')}</Label>
      <Textarea id={id} required minLength={VOICE_REASON_MIN} maxLength={500} value={value} aria-describedby={`${id}-hint`} onChange={(e) => onChange(e.target.value)} />
      <p id={`${id}-hint`} className="text-footnote text-muted-foreground">{hint ? `${hint} ` : ''}{missing > 0 ? tt('reasonMore', { count: missing }) : t('reasonHint')}</p>
    </div>
  );
}
