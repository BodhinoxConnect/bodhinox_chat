'use client';

// Khaga's lead temperature in the chat header ("Hot · 82"): the stored
// assessment's score, read with the same advisory GET as the contact panel.
// Nothing without a score, for viewers, or when assessments are off.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import { useCan } from '@/hooks/use-can';
import { cn } from '@/lib/utils';
import { leadTemperature, TEMPERATURE_STYLE } from '@/components/contacts/lead-score-cell';

export function HeaderLeadChip({ conversationId, refreshToken }: { conversationId: string; refreshToken?: string | number }) {
  const t = useTranslations('AiAssessment');
  const canUse = useCan('send-messages');
  const [read, setRead] = useState<{ conversationId: string; score: number | null; intent: string | null } | null>(null);

  useEffect(() => {
    if (!canUse) return;
    let cancelled = false;
    authFetch(`/api/ai/assess/conversation/${encodeURIComponent(conversationId)}`)
      .then(async (res) => {
        if (!res.ok) return null;
        const body = (await res.json().catch(() => null)) as { assessment?: { lead_score?: unknown; intent?: unknown; qualification?: { route_to_staff?: unknown } } | null } | null;
        const a = body?.assessment;
        // A health topic is never scored for sales.
        if (!a || a.qualification?.route_to_staff === true || typeof a.lead_score !== 'number') return { score: null, intent: null };
        return { score: a.lead_score, intent: typeof a.intent === 'string' ? a.intent : null };
      })
      .then((value) => {
        if (!cancelled && value) setRead({ conversationId, ...value });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [conversationId, canUse, refreshToken]);

  const current = read?.conversationId === conversationId ? read : null;
  if (!current || current.score === null) return null;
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
