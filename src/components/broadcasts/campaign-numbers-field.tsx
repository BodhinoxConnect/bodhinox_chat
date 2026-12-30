'use client';

// Several numbers for one campaign (backlog 74), in the last step of the wizard. The server checks every number again.
import { useTranslations } from 'next-intl';
import { numberLabel, type WhatsAppNumberDto } from '@/components/settings/numbers/use-whatsapp-numbers';
import { Checkbox } from '@/components/ui/checkbox';
import { InfoHint } from '@/components/ui/info-hint';
import { OptionSelect } from '@/components/ui/option-select';
import { MAX_CAMPAIGN_NUMBERS, type NumberChoice } from '@/lib/broadcasts/several-numbers-flag';

export const NUMBERS_PROBLEM_ID = 'campaign-numbers-problem';

type Num = WhatsAppNumberDto & { accessible?: boolean };
/** Numbers that can share a campaign with `main`: connected, of the same WhatsApp account, and this member may send from them. */
export function sharedNumbers(numbers: readonly Num[], main: Num | undefined): Num[] {
  const usable = (n: Num) => !n.removed && n.status === 'connected' && n.accessible !== false;
  return main?.waba_id && usable(main) ? [main, ...numbers.filter((n) => n.id !== main.id && n.waba_id === main.waba_id && usable(n))] : [];
}

/** What the campaign gets: the main number is always one of the chosen ones, and numbers that cannot be used are left out. Null: not complete. */
export function chosenNumbers(value: NumberChoice | null, usable: readonly Num[]): NumberChoice | null {
  if (!value || !usable.length) return null;
  if (value.mode === 'own') return value;
  const ids = usable.filter((n, i) => i === 0 || value.ids.includes(n.id)).map((n) => n.id).slice(0, MAX_CAMPAIGN_NUMBERS);
  return ids.length > 1 ? { mode: 'split', ids } : null;
}

export function CampaignNumbersField({ value, onChange, usable, people }: {
  value: NumberChoice | null;
  onChange: (value: NumberChoice | null) => void;
  /** sharedNumbers: the main one first. */
  usable: readonly Num[];
  /** How many people each number gets, once counted. */
  people: readonly { id: string; people: number }[] | null;
}) {
  const t = useTranslations('Campaigns.numbers');
  const tn = useTranslations('whatsappNumbers');
  const chosen = chosenNumbers(value, usable);
  const count = (id: string) => chosen && people?.find((n) => n.id === id)?.people;
  const shown = value?.mode === 'split' ? usable : value ? usable.filter((n) => count(n.id)) : [];
  const toggle = (id: string, on: boolean) => {
    const ids = value?.mode === 'split' ? value.ids.filter((x) => x !== id) : [];
    onChange({ mode: 'split', ids: on ? [...ids, id] : ids });
  };
  return (
    <div className="space-y-2" data-testid="campaign-numbers">
      <div className="flex items-center gap-1">
        <label htmlFor="campaign-numbers-mode" className="text-sm font-medium text-foreground">{t('title')}</label>
        <InfoHint text={t('hint')} />
      </div>
      <OptionSelect id="campaign-numbers-mode" className="h-11" value={value?.mode ?? ''}
        onValueChange={(mode) => onChange(mode === 'own' ? { mode } : mode === 'split' ? { mode, ids: usable.slice(0, MAX_CAMPAIGN_NUMBERS).map((n) => n.id) } : null)}
        options={[{ value: '', label: t('mode.one') }, { value: 'split', label: t('mode.split') }, { value: 'own', label: t('mode.own') }]} />
      {value?.mode === 'own' && usable[0] && <p className="text-xs text-muted-foreground">{t('ownHint', { number: numberLabel(usable[0], tn) })}</p>}
      {shown.length > 0 && (
        <ul aria-label={t('title')} className="divide-y divide-border/60 rounded-xl border border-border">
          {shown.map((n) => {
            const text = (
              <>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{numberLabel(n, tn)}</span>
                {!!count(n.id) && <span className="shrink-0 text-muted-foreground">{t('people', { count: count(n.id)! })}</span>}
              </>
            );
            return (
              <li key={n.id} className="text-sm text-foreground">
                {value?.mode === 'split' ? (
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2">
                    <Checkbox checked={n === usable[0] || value.ids.includes(n.id)} disabled={n === usable[0]} onCheckedChange={(on) => toggle(n.id, on === true)} />
                    {text}
                  </label>
                ) : <div className="flex min-h-11 items-center gap-3 px-3 py-2">{text}</div>}
              </li>
            );
          })}
        </ul>
      )}
      {value && !chosen && <p id={NUMBERS_PROBLEM_ID} role="alert" className="text-sm text-destructive">{t(usable.length ? 'tooFew' : 'mainNotUsable')}</p>}
      {value && <p className="text-xs text-muted-foreground">{t('metaNote')}</p>}
    </div>
  );
}
