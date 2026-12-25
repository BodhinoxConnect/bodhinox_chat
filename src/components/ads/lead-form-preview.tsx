'use client';

// A local, approximate preview of the instant form being made in "Add lead
// form": what the person filling it in sees on the current step. Drawn from the
// window's own values (no Meta call), so it is a guide, not Meta's rendering.

import { Check } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Handset } from '@/components/flows/phone-frame';
import { PANE_PHONE, PANE_PHONE_SPACE } from './step-panes';

export type LeadFormStep = 'questions' | 'privacy' | 'thanks';
/** Mirrors LEAD_FORM_BUTTONS in src/lib/meta-ads/graph.ts (server-only). */
export type LeadFormButton = 'none' | 'website' | 'whatsapp';
/** A question of the business's own; options null is a short answer. */
export type LeadFormQuestion = { label: string; options: string[] | null };

export function LeadFormPreview({ step, pageName, questions, custom, intro, higherIntent, privacyText, thankYouTitle, thankYou, button }: {
  step: LeadFormStep;
  pageName: string | null;
  /** Standard question types, in the order they are sent. */
  questions: string[];
  custom: LeadFormQuestion[];
  intro: { title: string; text: string } | null;
  higherIntent: boolean;
  privacyText: string;
  thankYouTitle: string;
  thankYou: string;
  button: LeadFormButton;
}) {
  const t = useTranslations('Ads.leadForm');
  const tp = useTranslations('Ads.preview');
  const name = pageName ?? tp('yourPage');
  const fields = [
    ...questions.map((q) => ({ label: t(`types.${q}`), options: null })),
    ...custom.map((c) => ({ label: c.label.trim() || t('customPlaceholder'), options: c.options })),
  ];
  const bar = 'block rounded-full bg-primary px-3 py-2 text-center font-semibold text-primary-foreground';

  return (
    <figure className="flex flex-col gap-3 lg:h-full" aria-label={tp('title')}>
      <figcaption className="text-xs font-medium text-muted-foreground lg:flex lg:h-7 lg:items-center">{tp('title')}</figcaption>
      <div className={PANE_PHONE_SPACE}>
        <Handset channel="instagram" bar="bg-card text-foreground" className={PANE_PHONE}>
          {/* tabIndex -1: a scroller would otherwise take keyboard focus. */}
          <div tabIndex={-1} className="slim-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto border-t border-border bg-card p-3 text-[13px] wrap-anywhere text-foreground">
            <div className="flex items-center gap-2">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-bold text-primary">{name.slice(0, 1).toUpperCase()}</span>
              <span className="min-w-0 truncate font-semibold">{name}</span>
            </div>
            {step === 'questions' ? (
              <>
                {intro && (
                  <div className="space-y-1 rounded-xl bg-muted/60 p-3">
                    <span className="block font-semibold">{intro.title.trim() || t('introTitlePlaceholder')}</span>
                    <span className="block text-muted-foreground">{intro.text.trim() || t('introTextPlaceholder')}</span>
                  </div>
                )}
                {fields.map(({ label, options }, i) => (
                  <div key={i} className="space-y-1">
                    <span className="block text-xs font-medium">{label}</span>
                    {options ? options.map((option, k) => (
                      <span key={k} className="flex items-center gap-2 text-xs">
                        <span aria-hidden className="size-3.5 shrink-0 rounded-full border border-border" />
                        <span className="min-w-0">{option.trim() || t('optionLabel', { n: k + 1 })}</span>
                      </span>
                    )) : <span className="block h-8 rounded-lg border border-border bg-muted/40" />}
                  </div>
                ))}
                <span className={bar}>{t('submit')}</span>
                {higherIntent && <p className="text-center text-xs text-muted-foreground">{t('checkNote')}</p>}
              </>
            ) : step === 'privacy' ? (
              <p className="text-muted-foreground">
                {t.rich('privacyLine', {
                  text: privacyText.trim() || t('privacyTextPlaceholder'),
                  link: (chunks) => <span className="text-primary underline">{chunks}</span>,
                })}
              </p>
            ) : (
              <div className="flex flex-1 flex-col items-center gap-2 text-center">
                <span className="flex size-12 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                  <Check className="size-6" aria-hidden />
                </span>
                <span className="text-base font-semibold">{thankYouTitle.trim() || t('thankYouTitlePlaceholder')}</span>
                <span className="text-muted-foreground">{thankYou.trim() || t('thankYouPlaceholder')}</span>
                {/* Pinned to the foot of the screen, so it shows however short the phone is. */}
                {button !== 'none' && <span className={`${bar} sticky bottom-0 mt-auto self-stretch`}>{button === 'whatsapp' ? t('chatOnWhatsApp') : t('visitWebsite')}</span>}
              </div>
            )}
          </div>
        </Handset>
      </div>
      <p className="text-xs text-muted-foreground">{tp('note')}</p>
    </figure>
  );
}
