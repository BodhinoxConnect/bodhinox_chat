'use client';

// A local, approximate preview of the instant form being made in "Add lead
// form": what the person filling it in sees on the current step. Drawn from the
// window's own values (no Meta call), so it is a guide, not Meta's rendering.

import { Check } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Handset } from '@/components/flows/phone-frame';

export type LeadFormStep = 'questions' | 'privacy' | 'thanks';

export function LeadFormPreview({ step, pageName, questions, custom, privacyText, thankYouTitle, thankYou, showWebsite }: {
  step: LeadFormStep;
  pageName: string | null;
  /** Standard question types, in the order they are sent. */
  questions: string[];
  custom: string[];
  privacyText: string;
  thankYouTitle: string;
  thankYou: string;
  showWebsite: boolean;
}) {
  const t = useTranslations('Ads.leadForm');
  const tp = useTranslations('Ads.preview');
  const name = pageName ?? tp('yourPage');
  const fields = [...questions.map((q) => t(`types.${q}`)), ...custom.map((c) => c.trim() || t('customPlaceholder'))];
  const bar = 'block rounded-full bg-primary px-3 py-2 text-center font-semibold text-primary-foreground';

  return (
    <figure className="space-y-2" aria-label={tp('title')}>
      <figcaption className="text-xs font-medium text-muted-foreground">{tp('title')}</figcaption>
      {/* Beside the form it is as tall as the window allows, so nothing has to scroll. */}
      <Handset channel="instagram" bar="bg-card text-foreground" className="mx-auto w-[280px] lg:aspect-auto lg:h-[min(586px,calc(100dvh-21rem))]">
        {/* tabIndex -1: a scroller would otherwise take keyboard focus. */}
        <div tabIndex={-1} className="slim-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto border-t border-border bg-card p-3 text-[13px] wrap-anywhere text-foreground">
          <div className="flex items-center gap-2">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-bold text-primary">{name.slice(0, 1).toUpperCase()}</span>
            <span className="min-w-0 truncate font-semibold">{name}</span>
          </div>
          {step === 'questions' ? (
            <>
              {fields.map((label, i) => (
                <div key={i} className="space-y-1">
                  <span className="block text-xs font-medium">{label}</span>
                  <span className="block h-8 rounded-lg border border-border bg-muted/40" />
                </div>
              ))}
              <span className={bar}>{t('submit')}</span>
            </>
          ) : step === 'privacy' ? (
            <p className="text-muted-foreground">
              {t.rich('privacyLine', {
                text: privacyText.trim() || t('privacyTextPlaceholder'),
                link: (chunks) => <span className="text-primary underline">{chunks}</span>,
              })}
            </p>
          ) : (
            <div className="flex flex-col items-center gap-3 pt-6 text-center">
              <span className="flex size-12 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                <Check className="size-6" aria-hidden />
              </span>
              <span className="text-base font-semibold">{thankYouTitle.trim() || t('thankYouTitlePlaceholder')}</span>
              <span className="text-muted-foreground">{thankYou.trim() || t('thankYouPlaceholder')}</span>
              {showWebsite && <span className={`${bar} self-stretch`}>{t('visitWebsite')}</span>}
            </div>
          )}
        </div>
      </Handset>
      <p className="text-xs text-muted-foreground">{tp('note')}</p>
    </figure>
  );
}
