'use client';

// The contact panel's one Khaga AI section: the row shows Khaga and the live
// lead temperature ("Hot 82"); open, it holds the lead score (ring, intent,
// signals, reasoning, refresh) and the chat summary. Each part shows only when
// the member may use it; the section hides when neither is available.

import { RefreshCw } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { KhagaIcon } from '@/components/agents/khaga-icon';
import { leadTemperature, TEMPERATURE_STYLE } from '@/components/contacts/lead-score-cell';
import { Button } from '@/components/ui/button';
import { AiSummaryPanel } from '@/components/inbox/ai-assist/ai-summary-panel';
import { AssessmentBody, useAssessment } from '@/components/inbox/ai-assessment/assessment-panel';
import { cn } from '@/lib/utils';

export function KhagaSection({
  conversationId,
  refreshToken,
  canSummarize,
  summaryClassName,
}: {
  conversationId: string;
  refreshToken?: string | number;
  canSummarize: boolean;
  summaryClassName?: string;
}) {
  const t = useTranslations('Inbox.contactPanel');
  const tScore = useTranslations('AiAssessment');
  const reading = useAssessment(conversationId, refreshToken);
  if (!reading && !canSummarize) return null;

  const score = reading?.assessment && !reading.assessment.qualification?.route_to_staff ? reading.assessment.lead_score : null;
  const temperature = score !== null ? leadTemperature(score) : null;
  const style = temperature ? TEMPERATURE_STYLE[temperature] : null;
  const ScoreIcon = style?.icon;

  return (
    <details data-panel-section="khaga">
      <summary className={summaryClassName}>
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-orange-50 ring-1 ring-orange-200 dark:bg-orange-500/10 dark:ring-orange-500/30">
          <KhagaIcon activity={reading?.busy ? 'thinking' : 'idle'} className="size-4" />
        </span>
        <h3 className="flex-1">{t('khaga')}</h3>
        {temperature && style && ScoreIcon && (
          <span
            data-khaga-score={temperature}
            title={`${tScore(`temperature.${temperature}`)} · ${score}/100`}
            className={cn('inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-semibold ring-1', style.chip)}
          >
            <ScoreIcon className="size-3" aria-hidden />
            {tScore(`temperatureShort.${temperature}`)}
            <span className="tabular-nums">{score}</span>
          </span>
        )}
      </summary>
      <div className="space-y-3 pb-1">
        {reading && (
          <section aria-label={tScore('title')} className="space-y-2 text-xs">
            <div className="flex items-center gap-2">
              <h4 className="text-muted-foreground flex-1 text-[11px] font-semibold tracking-wide uppercase">{tScore('leadScore')}</h4>
              {reading.enabled && (
                <Button size="icon-sm" variant="ghost" aria-label={tScore('refresh')} title={tScore('refresh')} disabled={reading.busy} onClick={reading.refresh}>
                  <RefreshCw className={cn('size-3.5', reading.busy && 'animate-spin')} />
                </Button>
              )}
            </div>
            <AssessmentBody assessment={reading.assessment} />
          </section>
        )}
        {canSummarize && (
          <section className={cn(reading && 'border-border border-t pt-2')}>
            <h4 className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">{t('khagaSummary')}</h4>
            <AiSummaryPanel key={conversationId} conversationId={conversationId} embedded />
          </section>
        )}
      </div>
    </details>
  );
}
