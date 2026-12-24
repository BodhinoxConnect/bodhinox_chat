'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import { AlertTriangle, ChevronRight, Clock, Inbox, Timer, UserX } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import type { DashboardOperations } from '@/lib/dashboard/operations-types';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { PageLoading } from '@/components/ui/page-loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

export function OperationsPanel({
  days: fixedDays,
  onReplyTarget,
}: {
  /** The period of the page it sits on (Analytics); without one the panel has its own control. */
  days?: 7 | 30 | 90;
  onReplyTarget?: (minutes: number) => void;
}) {
  const t = useTranslations('Dashboard.operations');
  const { accountId } = useAuth();
  const [ownDays, setDays] = useState<7 | 30 | 90>(30);
  const days = fixedDays ?? ownDays;
  const [result, setResult] = useState<{
    accountId: string;
    days: number;
    data: DashboardOperations;
  } | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const data =
    result && result.accountId === accountId && result.days === days
      ? result.data
      : null;

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    let running = false;
    async function load() {
      if (running || document.visibilityState === 'hidden') return;
      running = true;
      try {
        const response = await authFetch(
          `/api/dashboard/operations?days=${days}`,
          { cache: 'no-store', signal: controller.signal }
        );
        if (!response.ok) throw new Error('operations');
        const next: DashboardOperations = await response.json();
        if (!controller.signal.aborted) {
          setResult({ accountId: accountId!, days, data: next });
          setError(false);
          onReplyTarget?.(next.replyTargetMinutes);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        running = false;
      }
    }
    void load();
    const interval = setInterval(() => void load(), 60_000);
    const visible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      controller.abort();
      clearInterval(interval);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [accountId, days, retry, onReplyTarget]);

  return (
    <section className="space-y-3.5" aria-label={t('title')} data-support-area="home.operations">
      <div className="flex flex-wrap items-end justify-between gap-3 pt-2">
        <h2 className="text-foreground min-w-0 text-[17px] font-semibold tracking-tight">{t('title')}</h2>
        {fixedDays ? <p className="text-muted-foreground text-xs">{t('period', { count: days })}</p> : <SegmentedControl
          aria-label={t('range')}
          value={String(days)}
          onValueChange={(v) => {
            setError(false);
            setDays(Number(v) as typeof days);
          }}
          options={([7, 30, 90] as const).map((value) => ({ value: String(value), label: t('days', { count: value }) }))}
        />}
      </div>
      {error && (
        <div
          role="alert"
          className="border-destructive/30 bg-destructive/5 flex flex-wrap items-center gap-3 rounded-xl border p-4 text-sm"
        >
          <span>{t('error')}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setRetry((value) => value + 1)}
          >
            {t('retry')}
          </Button>
        </div>
      )}
      {!data && !error && (
        <div className="border-border bg-card rounded-xl border p-2">
          <PageLoading rows={3} />
        </div>
      )}
      {data && <OperationsContent data={data} />}
    </section>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="h-full">
      <CardContent className="space-y-3">
        <h3 className="text-foreground text-[15px] font-semibold tracking-tight">{title}</h3>
        {children}
      </CardContent>
    </Card>
  );
}

// Setup steps live in the Home checklist (one place), not here.
export function OperationsContent({ data }: { data: DashboardOperations }) {
  const t = useTranslations('Dashboard.operations');
  const format = useFormatter();
  const [pipelineId, setPipelineId] = useState('');
  const selected =
    data.pipelines.find((item) => item.id === pipelineId) ?? data.pipelines[0];
  const minutes = (value: number | null) =>
    value === null ? '—' : t('minutes', { count: Math.round(value * 10) / 10 });
  const timestamp = (value: string) =>
    format.dateTime(new Date(value), {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  const cards = [
    {
      key: 'waiting',
      value: data.attention.waiting,
      href: '/inbox?filter=waiting',
      icon: Inbox,
      tone: 'accent',
    },
    {
      key: 'overTarget',
      value: data.attention.overTarget,
      href: '/inbox?filter=waiting',
      icon: Clock,
      tone: 'warn',
    },
    {
      key: 'unassigned',
      value: data.attention.unassigned,
      href: '/inbox?filter=unassigned',
      icon: UserX,
      tone: 'warn',
    },
    {
      key: 'expiring',
      value: data.attention.expiring,
      href: '/inbox?filter=expiring-soon',
      icon: Timer,
      tone: 'warn',
    },
  ] as const;
  return (
    <>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-5">
        {cards.map((card) => (
          <Link key={card.key} href={card.href} className={ATTENTION_ROW}>
            <AttentionIcon icon={card.icon} tone={card.value > 0 ? card.tone : 'none'} />
            <span className="min-w-0 flex-1">
              <span className="text-foreground block text-xl leading-tight font-bold tabular-nums">
                {card.value}
              </span>
              <span className="text-muted-foreground line-clamp-2 text-xs leading-tight">{t(card.key)}</span>
            </span>
            <ChevronRight aria-hidden className={ATTENTION_CHEVRON} />
          </Link>
        ))}
        <a href="#operations-failures" className={ATTENTION_ROW}>
          <AttentionIcon icon={AlertTriangle} tone={data.attention.failed > 0 ? 'bad' : 'none'} />
          <span className="min-w-0 flex-1">
            <span className="text-foreground block text-xl leading-tight font-bold tabular-nums">
              {data.attention.failed}
            </span>
            <span className="text-muted-foreground line-clamp-2 text-xs leading-tight">{t('failed')}</span>
          </span>
          <ChevronRight aria-hidden className={ATTENTION_CHEVRON} />
        </a>
      </div>
      <p className="text-muted-foreground text-xs">
        {t('target', { count: data.replyTargetMinutes })}{' '}
        <Link href="/settings?tab=inbox" className="text-primary font-medium hover:underline">
          {t('editTarget')}
        </Link>
      </p>
      <div className="grid items-stretch gap-3.5 lg:grid-cols-2">
        <Panel title={t('queue')}>
          {!data.queue.length ? (
            <p className="text-muted-foreground text-sm">{t('queueEmpty')}</p>
          ) : (
            <ul className="divide-border divide-y">
              {data.queue.map((item) => (
                <li key={item.id} className="py-2.5">
                  <Link
                    className="text-foreground hover:text-primary font-medium transition-colors duration-150"
                    href={`/inbox?c=${encodeURIComponent(item.id)}`}
                  >
                    {item.name}
                  </Link>
                  <p className="text-muted-foreground mt-1 text-xs">
                    {t('waitingSince', { time: timestamp(item.waitingSince) })}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {t('closesAt', { time: timestamp(item.closesAt) })}
                  </p>
                  {(!item.assigned || item.handedOff) && (
                    <p className="mt-1.5 flex flex-wrap gap-1 text-xs">
                      {!item.assigned && <span className={SOFT_PILL}>{t('unassigned')}</span>}
                      {item.handedOff && <span className={SOFT_PILL}>{t('handedOff')}</span>}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <div id="operations-failures" className="scroll-mt-4">
          <Panel title={t('failures')}>
            {!data.failedMessages.length ? (
              <p className="text-muted-foreground text-sm">
                {t('failuresEmpty')}
              </p>
            ) : (
              <ul className="divide-border divide-y">
                {data.failedMessages.map((item) => (
                  <li key={item.id} className="py-2.5">
                    <Link
                      href={`/inbox?c=${encodeURIComponent(item.conversationId)}`}
                      className="text-foreground hover:text-primary font-medium transition-colors duration-150"
                    >
                      {item.name}
                    </Link>
                    <p className="mt-1 line-clamp-2 text-sm break-words">
                      {item.preview || t('mediaMessage')}
                    </p>
                    <p className="text-muted-foreground mt-1 text-xs">
                      {timestamp(item.at)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
        <Panel title={t('team')}>
          <div className="overflow-x-auto">
            <table className="border-border w-full overflow-hidden rounded-lg border text-start text-sm [border-collapse:separate] [border-spacing:0]">
              <thead className="bg-muted text-muted-foreground text-xs">
                <tr>
                  <th className="px-3 py-2 font-semibold">{t('member')}</th>
                  <th className="px-3 py-2 text-end font-semibold">{t('open')}</th>
                  <th className="px-3 py-2 text-end font-semibold">{t('replies')}</th>
                  <th className="px-3 py-2 text-end font-semibold">{t('median')}</th>
                </tr>
              </thead>
              <tbody>
                {data.team.map((member) => (
                  <tr key={member.id} className="hover:bg-muted/50 transition-colors duration-150">
                    <th className="border-border border-t px-3 py-2.5 font-medium">{member.name}</th>
                    <td className="border-border border-t px-3 py-2.5 text-end tabular-nums">{member.open}</td>
                    <td className="border-border border-t px-3 py-2.5 text-end tabular-nums">{member.replies}</td>
                    <td className="border-border border-t px-3 py-2.5 text-end tabular-nums">{minutes(member.medianMinutes)}</td>
                  </tr>
                ))}
                <tr className="hover:bg-muted/50 transition-colors duration-150">
                  <th className="border-border border-t px-3 py-2.5 font-medium">{t('automated')}</th>
                  <td className="border-border border-t px-3 py-2.5 text-end tabular-nums">—</td>
                  <td className="border-border border-t px-3 py-2.5 text-end tabular-nums">{data.automated.replies}</td>
                  <td className="border-border border-t px-3 py-2.5 text-end tabular-nums">{minutes(data.automated.medianMinutes)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          {!data.team.length && (
            <p className="text-muted-foreground text-xs">{t('teamEmpty')}</p>
          )}
        </Panel>
        <Panel title={t('pipelines')}>
          {selected ? (
            <>
              <div className="space-y-1 text-sm">
                <span id="ops-pipeline-label">{t('pipeline')}</span>
                <Select value={selected.id} onValueChange={(v) => { if (v) setPipelineId(v); }}>
                  <SelectTrigger aria-labelledby="ops-pipeline-label" className="min-h-11 w-full sm:min-h-9">
                    <SelectValue>{(v: string) => data.pipelines.find((item) => item.id === v)?.name ?? ''}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {data.pipelines.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                {(['open', 'won', 'lost', 'idle'] as const).map((key) => (
                  <div key={key}>
                    <dt className="text-muted-foreground">{t(key)}</dt>
                    <dd className="text-xl font-bold tabular-nums">{selected[key]}</dd>
                  </div>
                ))}
              </dl>
              <p className="text-muted-foreground text-xs">
                {t('avgDaysToWin', {
                  value:
                    selected.avgDaysToWin === null
                      ? '—'
                      : Math.round(selected.avgDaysToWin * 10) / 10,
                })}
              </p>
              <Link
                href="/pipelines"
                className="text-primary text-sm font-medium hover:underline"
              >
                {t('openPipelines')}
              </Link>
            </>
          ) : (
            <p className="text-muted-foreground text-sm">
              {t('pipelinesEmpty')}
            </p>
          )}
        </Panel>
        <Panel title={t('campaigns')}>
          <dl className="space-y-2 text-sm">
            {(
              [
                'automationRuns',
                'automationFailed',
                'flowFailed',
                'templatesApproved',
                'templatesRejected',
              ] as const
            ).map((key) => (
              <div key={key} className="flex justify-between gap-3">
                <dt className="text-muted-foreground">{t(key)}</dt>
                <dd className="font-semibold tabular-nums">{data.campaigns[key]}</dd>
              </div>
            ))}
          </dl>
          {data.campaigns.topFailingFlow && (
            <p className="text-sm">
              {t('topFailingFlow', { name: data.campaigns.topFailingFlow })}
            </p>
          )}
          <div className="text-primary flex gap-4 text-sm font-medium">
            <Link href="/automations" className="hover:underline">
              {t('automations')}
            </Link>
            <Link href="/automation" className="hover:underline">
              {t('flows')}
            </Link>
          </div>
          <h4 className="border-border border-t pt-3 text-sm font-medium">
            {t('latestBroadcast')}
          </h4>
          {data.latestBroadcast ? (
            <>
              <Link href="/broadcasts" className="text-primary font-medium hover:underline">
                {data.latestBroadcast.name}
              </Link>
              <dl className="grid grid-cols-2 gap-2 text-sm">
                {(['delivered', 'read', 'replied', 'failed'] as const).map(
                  (key) => (
                    <div key={key}>
                      <dt className="text-muted-foreground">{t(key)}</dt>
                      <dd className="font-semibold tabular-nums">{data.latestBroadcast![key]}</dd>
                    </div>
                  )
                )}
              </dl>
            </>
          ) : (
            <p className="text-muted-foreground text-sm">
              {t('broadcastEmpty')}
            </p>
          )}
        </Panel>
      </div>
    </>
  );
}

const ATTENTION_ROW =
  'group border-border bg-card hover:bg-muted/60 flex items-center gap-3 rounded-xl border p-3 transition-colors duration-150';
const ATTENTION_CHEVRON =
  'text-muted-foreground size-4 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 rtl:-scale-x-100 rtl:group-hover:-translate-x-0.5';
const SOFT_PILL = 'bg-muted text-muted-foreground inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium';

const ATTENTION_TONE = {
  accent: 'bg-primary/10 text-primary',
  warn: 'bg-amber-500/12 text-amber-700 dark:text-amber-400',
  bad: 'bg-red-500/12 text-red-600 dark:text-red-400',
  none: 'bg-muted text-muted-foreground',
} as const;

function AttentionIcon({
  icon: Icon,
  tone,
}: {
  icon: typeof Inbox;
  tone: keyof typeof ATTENTION_TONE;
}) {
  return (
    <span
      aria-hidden
      className={cn('flex size-9 shrink-0 items-center justify-center rounded-[10px]', ATTENTION_TONE[tone])}
    >
      <Icon className="size-4" />
    </span>
  );
}
