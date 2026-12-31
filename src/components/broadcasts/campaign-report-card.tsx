'use client';

/**
 * On the campaign page while CAMPAIGN_REPORTS_ENABLED is on (backlog 312, GET /api/analytics/campaign-details): who reacted to the
 * message, who opted out after it, and when the campaign was paused, why and by whom. The page learns from its retries call whether to
 * ask at all; a member who may not see these figures (403, 404) sees nothing.
 */
import { useTranslations } from 'next-intl';

import { reportQuery, useReport } from '@/components/analytics/shared';
import { Bdi } from '@/components/ui/bdi';
import { InlineError } from '@/components/ui/inline-error';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { CampaignDetails } from '@/lib/analytics/campaign-reports';
import { getBroadcastStatus } from '@/lib/broadcast-status';

/** Reasons with a text of their own (broadcasts.pause_reason); a newer one reads as "other". */
const REASONS = ['spam_limit', 'payment_issue', 'products_unavailable', 'max_price', 'template_unavailable', 'token_invalid', 'awaiting_template',
  'template_changed', 'cost_cap', 'offer_ended', 'plan_limit', 'not_sending', 'held_dropped'] as const;

export function CampaignReportCard({ campaignId, sms = false, status }: { campaignId: string; sms?: boolean; /** Read again when it changes; not on every count while sending, the report is heavy. */ status: string }) {
  const t = useTranslations('Analytics.campaignReports');
  const busy = useTranslations('Analytics.inboxReports')('busy');
  const tStatus = useTranslations('Broadcasts.status');
  const former = useTranslations('Analytics.reports')('formerMember');
  const { formatDate } = useWorkspaceTime();
  const report = useReport<{ details: CampaignDetails }>('campaign-details', reportQuery({ campaignId, status }), true, true);
  if (report.status === 403 || report.status === 404) return null;
  if (report.error) return <InlineError message={report.refusal?.code === 'busy' ? busy : undefined} onRetry={report.retry} />;
  const details = report.data?.details;
  if (!details) return null;
  const { pauses, reactions, optOuts } = details;
  // An SMS campaign keeps the same reasons for faults at the SMS provider: the texts here name Meta, the page itself says what is wrong.
  const reason = (key: string) => t(`reasons.${(!sms || key === 'template_changed') && REASONS.find((known) => known === key) || 'other'}`);
  // The SMS worker also pauses without a reason, so an SMS line without a person is not a person's.
  const unexplained = (line: (typeof pauses.lines)[number]) => sms && line.state === 'paused' && !line.reason && !line.person && !line.former;
  return (
    <section data-support-area="campaigns.broadcast-detail.reactions" aria-label={t('title')} aria-busy={report.refreshing}
      className="divide-y divide-separator rounded-group border border-separator bg-grouped-surface text-sm">
      {!!reactions?.sent && (
        <div className="space-y-1 p-4">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <h2 className="font-medium text-foreground">{t('reactions', { count: reactions.people })}</h2>
            {reactions.top.length > 0 && (
              <ul aria-label={t('topEmojis')} className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
                {reactions.top.map((one) => <li key={one.emoji}>{one.emoji} <span className="font-medium">{one.people.toLocaleString()}</span></li>)}
              </ul>
            )}
          </div>
          {reactions.known < reactions.sent && <p className="text-xs text-muted-foreground">{t('reactionsKnown', { known: reactions.known, sent: reactions.sent })}</p>}
        </div>
      )}
      {!!reactions?.sent && optOuts !== null && (
        <div className="space-y-1 p-4">
          <h2 className="font-medium text-foreground">{t('optOuts', { count: optOuts })}</h2>
          <p className="text-xs text-muted-foreground">{t('optOutsNote')}</p>
        </div>
      )}
      <div className="space-y-2 p-4">
        <h2 className="font-medium text-foreground">{t('history')}</h2>
        {pauses.lines.length ? (
          <ol className="slim-scroll max-h-64 divide-y divide-separator overflow-y-auto outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50" tabIndex={pauses.lines.length > 5 ? 0 : undefined} aria-label={t('history')}>
            {pauses.lines.map((line, i) => (
              <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-4 py-1.5">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {tStatus(getBroadcastStatus(line.state).label)}
                  {(line.reason || line.person || line.former || unexplained(line)) && (
                    <span className="text-muted-foreground">{' · '}{line.reason || unexplained(line) ? reason(line.reason ?? 'other') : <Bdi>{line.person || former}</Bdi>}</span>
                  )}
                </span>
                <time dateTime={line.at} className="text-xs text-muted-foreground tabular-nums">{formatDate(line.at)}</time>
              </li>
            ))}
          </ol>
        ) : status === 'paused' || status === 'cancelled' ? (
          // Its line is too old or was not written: what is known is what it is now. Not while the line is still being read.
          !report.refreshing && <p className="text-muted-foreground">{tStatus(status)}</p>
        ) : !pauses.since && <p className="text-muted-foreground">{t('historyEmpty')}</p>}
        {pauses.more && <p className="text-xs text-muted-foreground">{t('historyMore', { count: pauses.lines.length })}</p>}
        {pauses.since && <p className="text-xs text-muted-foreground">{t('since', { date: formatDate(pauses.since, 'day') })}</p>}
      </div>
    </section>
  );
}
