'use client';

// Khaga's lead temperature in the chat header ("Hot · 82"): the stored
// assessment's score, from the same shared read as the contact panel
// (assessment-store.ts), so opening a chat fetches it once (risk R8). New
// customer messages re-read it at most once a minute, not on every message.
// Nothing without a score, for viewers, or when assessments are off.

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { useCan } from '@/hooks/use-can';
import { cn } from '@/lib/utils';
import { leadTemperature, TEMPERATURE_STYLE } from '@/components/contacts/lead-score-cell';
import { readAssessment, useAssessmentRead, type AssessmentRead } from './assessment-store';

/** The longest the chip shows a read before a new customer message re-reads it. */
export const CHIP_MAX_AGE_MS = 60_000;

/** The chip's score and intent, or null when it shows nothing (a health topic is never scored for sales). */
export function chipReading(read: AssessmentRead | undefined): { score: number; intent: string | null } | null {
  if (read?.kind !== 'ok') return null;
  const a = read.assessment;
  if (!a || a.qualification?.route_to_staff === true || typeof a.lead_score !== 'number') return null;
  return { score: a.lead_score, intent: typeof a.intent === 'string' ? a.intent : null };
}

/** `refreshToken`: changes when a customer message arrives (not on the team's own sends). */
export function HeaderLeadChip({ conversationId, refreshToken }: { conversationId: string; refreshToken?: string | number }) {
  const t = useTranslations('AiAssessment');
  const canUse = useCan('send-messages');
  const read = useAssessmentRead(canUse ? conversationId : null);

  useEffect(() => {
    if (canUse) void readAssessment(conversationId, CHIP_MAX_AGE_MS);
  }, [conversationId, canUse, refreshToken]);

  const current = canUse ? chipReading(read) : null;
  if (!current) return null;
  const temperature = leadTemperature(current.score);
  const style = TEMPERATURE_STYLE[temperature];
  const Icon = style.icon;
  const label = t(`temperature.${temperature}`);
  const intent = current.intent && t.has(`intents.${current.intent}`) ? t(`intents.${current.intent}`) : null;
  const title = intent ? `${label} · ${current.score}/100 · ${intent}` : `${label} · ${current.score}/100`;
  return (
    <span
      data-header-lead={temperature}
      title={title}
      aria-label={title}
      className={cn('inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-semibold ring-1', style.chip)}
    >
      <Icon className="size-3.5" aria-hidden />
      <span className="hidden @lg:inline">{t(`temperatureShort.${temperature}`)}</span>
      <span className="tabular-nums">{current.score}</span>
    </span>
  );
}
