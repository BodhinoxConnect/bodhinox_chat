'use client';

/** "Only people who opted in" and "Only these countries" (backlog 72), in the audience step of a WhatsApp campaign. */

import { useCallback, useId, useMemo } from 'react';
import { X } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { Checkbox } from '@/components/ui/checkbox';
import { OptionSelect } from '@/components/ui/option-select';
import { CAMPAIGN_COUNTRIES, type AudienceLimits } from '@/lib/broadcasts/audience-limits-flag';
import { countryName } from '@/lib/geo/country';

/** The other countries whose numbers start with the same calling code, which a number cannot tell apart. +1 has some twenty more; +7 is told apart. */
const SAME_CODE: Record<string, string[]> = { US: ['CA'], GB: ['GG', 'IM', 'JE'], AU: ['CC', 'CX'], IT: ['VA'], NO: ['SJ'], MA: ['EH'], RE: ['YT'], FI: ['AX'] };

/** What a choice of this filter reaches: "United States, Canada and other +1 countries". Other country lists keep their own names. */
function useChoiceName(): (code: string) => string {
  const t = useTranslations('Campaigns.sendControls');
  const locale = useLocale();
  return useCallback((code) => {
    const countries = [code, ...(SAME_CODE[code] ?? [])].map((c) => countryName(locale, c)).join(', ');
    return code === 'US' ? t('plusOne', { countries }) : countries;
  }, [t, locale]);
}

/** " · Only people who opted in · India, Nepal" for the review, or "". */
export function useAudienceLimitsText(): (audience: AudienceLimits) => string {
  const t = useTranslations('Campaigns.sendControls');
  const choiceName = useChoiceName();
  return (audience) => [...(audience.onlyOptedIn ? [t('onlyOptedIn')] : []),
    ...(audience.countries?.length ? [audience.countries.map(choiceName).join(', ')] : [])].map((part) => ` · ${part}`).join('');
}

/** `available` false: the switch is off, so what a draft or a copied campaign has can only be taken away. */
export function AudienceLimitsFields({ value, available, onChange }: {
  value: AudienceLimits; available: boolean; onChange: (next: AudienceLimits) => void;
}) {
  const t = useTranslations('Campaigns.sendControls');
  const locale = useLocale();
  const choiceName = useChoiceName();
  const id = useId();
  const countries = value.countries ?? [];
  const setCountries = (next: string[]) => onChange({ countries: next.length ? next : undefined });
  const choices = useMemo(() => [...CAMPAIGN_COUNTRIES].map(([code, calling]) => ({ value: code, label: code === 'US' ? choiceName(code) : `${choiceName(code)} (+${calling})` }))
    .sort((a, b) => a.label.localeCompare(b.label, locale)), [choiceName, locale]);
  return (
    <div className="space-y-3 rounded-xl border border-border p-4">
      {!available && <p role="alert" className="text-sm text-destructive">{t('limitsOff')}</p>}
      {(available || value.onlyOptedIn) && (
        <label className="flex min-h-11 items-start gap-2 text-sm font-medium text-foreground">
          <Checkbox className="mt-0.5" checked={value.onlyOptedIn === true} onCheckedChange={(checked) => onChange({ onlyOptedIn: checked === true ? true : undefined })} />
          <span>
            {t('onlyOptedIn')}
            <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{t('onlyOptedInHint')}</span>
          </span>
        </label>
      )}
      <div>
        <p id={`${id}-countries`} className="text-sm font-medium text-foreground">{t('countries')}</p>
        <p id={`${id}-hint`} className="mt-0.5 text-xs text-muted-foreground">{t('countriesHint')}</p>
        <div role="group" aria-labelledby={`${id}-countries`} className="mt-2 flex flex-wrap items-center gap-2">
          {countries.map((c) => (
            <button key={c} type="button" onClick={() => setCountries(countries.filter((x) => x !== c))} aria-label={t('removeCountry', { country: choiceName(c) })}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-[22px] bg-primary/10 px-3 py-1 text-left text-[13px] font-medium text-primary outline-none hover:bg-primary/20 focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
              {choiceName(c)} <X className="size-3.5 shrink-0" aria-hidden />
            </button>
          ))}
          {available && (
            <OptionSelect fit value="" placeholder={t(countries.length ? 'addCountry' : 'allCountries')} aria-label={t('addCountry')} aria-describedby={`${id}-hint`}
              onValueChange={(c) => setCountries([...countries, c])} options={choices.filter((o) => !countries.includes(o.value))} />
          )}
        </div>
      </div>
    </div>
  );
}
