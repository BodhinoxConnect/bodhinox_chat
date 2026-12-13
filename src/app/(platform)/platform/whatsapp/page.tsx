'use client';

// Console: WhatsApp accounts, for running the Meta Tech Provider. How many WABAs Embedded Signup
// newly onboarded in the last rolling 7 days against Meta's weekly limit (amber from 80%, red at
// the limit), every WhatsApp number across workspaces (problems first; filter by connection and
// "has a problem") and the recent Embedded Signup attempts with Meta's error codes and trace ids
// (filter to failures). Ids, Meta status values and categories only: never a token or a message.

import { Fragment, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Checkbox } from '@/components/ui/checkbox';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import type { PlatformOnboardingWeek, PlatformWhatsAppAccounts } from '@/types/platform';
import { platformApi } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, DetailsRow, StatusPill, TableSkeleton, Td, Th, Tr,
  useEnumLabel, widestHide, type DetailItem, type Tone,
} from '../../_components/console-ui';

type StatusFilter = 'all' | 'connected' | 'disconnected';

const Code = ({ children }: { children: string | null }) =>
  (children ? <span className="font-mono text-xs break-all">{children}</span> : <span className="text-muted-foreground">-</span>);

const phone = (digits: string | null) => (digits ? `+${digits}` : null);

function Toggle({ checked, onChange, children }: { checked: boolean; onChange: (on: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="text-callout flex min-h-11 items-center gap-2.5 sm:min-h-8">
      <Checkbox checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      {children}
    </label>
  );
}

const LEVEL: Record<PlatformOnboardingWeek['level'], { tone: Tone; bar: string; text: string }> = {
  ok: { tone: 'green', bar: 'bg-emerald-500', text: 'text-foreground' },
  warning: { tone: 'amber', bar: 'bg-amber-500', text: 'text-amber-700 dark:text-amber-300' },
  limit: { tone: 'red', bar: 'bg-red-500', text: 'text-red-700 dark:text-red-300' },
};

/** This week's newly onboarded WABAs against Meta's limit. */
function OnboardingCounter({ week }: { week: PlatformOnboardingWeek }) {
  const t = useTranslations('Platform.whatsapp.onboarding');
  const style = LEVEL[week.level];
  const percent = Math.min(100, Math.round((week.count / week.limit) * 100));
  return (
    <ConsoleSection title={t('title')} description={t('hint')} testId="whatsapp-onboarding">
      <div className="flex flex-col gap-3" data-level={week.level}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p className={cn('text-title-2 tabular-nums', style.text)}>{t('count', { count: week.count, limit: week.limit })}</p>
          <StatusPill tone={style.tone}>{t(`levels.${week.level}`)}</StatusPill>
        </div>
        <div className="bg-muted h-2 w-full overflow-hidden rounded-full" role="meter" aria-valuemin={0} aria-valuemax={week.limit}
          aria-valuenow={Math.min(week.count, week.limit)} aria-label={t('title')}>
          <div className={cn('h-full rounded-full transition-[width] duration-300', style.bar)} style={{ width: `${percent}%` }} />
        </div>
        {week.level !== 'ok' && (
          <p className={cn('text-footnote flex items-start gap-2', style.text)} role="status">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {t(week.level === 'limit' ? 'atLimit' : 'nearLimit')}
          </p>
        )}
      </div>
    </ConsoleSection>
  );
}

function WhatsAppAccountsContent() {
  const t = useTranslations('Platform.whatsapp');
  const label = useEnumLabel();
  const [status, setStatus] = useState<StatusFilter>('all');
  const [problem, setProblem] = useState(false);
  const [failures, setFailures] = useState(false);
  const [data, setData] = useState<PlatformWhatsAppAccounts | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    const params = new URLSearchParams({ status });
    if (problem) params.set('problem', '1');
    if (failures) params.set('failures', '1');
    return platformApi<PlatformWhatsAppAccounts>(`/api/platform/whatsapp?${params}`).then(setData, () => setFailed(true));
  }, [status, problem, failures]);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.whatsapp">
      <ConsolePageHeader title={t('title')} description={t('intro')} audited={false} />
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(); }} />}
      {!data && !failed && (
        <>
          <CardSkeleton count={1} lines={2} />
          <TableSkeleton columns={6} rows={5} />
        </>
      )}
      {data && (
        <>
          <OnboardingCounter week={data.onboarding} />

          <section className="flex flex-col gap-3" aria-labelledby="whatsapp-numbers">
            <h2 id="whatsapp-numbers" className="text-title-3 text-foreground">{t('numbers.title')}</h2>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <SegmentedControl<StatusFilter> aria-label={t('numbers.statusFilter')} size="sm" value={status} onValueChange={setStatus}
                options={(['all', 'connected', 'disconnected'] as const).map((value) => ({ value, label: t(`numbers.filters.${value}`) }))} />
              <Toggle checked={problem} onChange={setProblem}>{t('numbers.problemOnly')}</Toggle>
            </div>
            {data.numbers.length === 0 ? (
              <ConsoleSection>
                <p className="text-callout text-muted-foreground flex items-center gap-2">
                  <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden />
                  {t(problem ? 'numbers.noProblems' : 'numbers.empty')}
                </p>
              </ConsoleSection>
            ) : (
              <>
                <ConsoleTable label={t('numbers.title')} testId="whatsapp-numbers-table">
                  <thead>
                    <tr>
                      <Th>{t('numbers.columns.workspace')}</Th>
                      <Th>{t('numbers.columns.number')}</Th>
                      <Th>{t('numbers.columns.status')}</Th>
                      <Th hide="lg">{t('numbers.columns.via')}</Th>
                      <Th hide="xl">{t('numbers.columns.quality')}</Th>
                      <Th hide="2xl">{t('numbers.columns.tier')}</Th>
                      <Th hide="4xl">{t('numbers.columns.nameStatus')}</Th>
                      <Th hide="md">{t('numbers.columns.problem')}</Th>
                      <Th hide="3xl">{t('numbers.columns.wabaId')}</Th>
                      <Th hide="5xl">{t('numbers.columns.connectedAt')}</Th>
                      <Th hide="6xl">{t('numbers.columns.payment')}</Th>
                      <Th hide="7xl">{t('numbers.columns.verification')}</Th>
                      <Th hide="7xl">{t('numbers.columns.review')}</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.numbers.map((n) => {
                      const via = t(`numbers.via.${n.connectedVia}`);
                      const quality = label('quality', n.qualityRating);
                      const tier = label('tier', n.messagingLimitTier);
                      const nameStatus = label('nameStatus', n.nameStatus);
                      const payment = n.paymentMethodStatus ? t(`numbers.payment.${n.paymentMethodStatus === 'missing' ? 'missing' : 'added'}`) : '-';
                      const verification = label('accountStatus', n.businessVerificationStatus);
                      const review = label('accountStatus', n.accountReviewStatus);
                      const problems = [
                        n.healthError && label('healthError', n.healthError),
                        n.accountIssue,
                        !n.healthError && !n.accountIssue && n.qualityRating?.toUpperCase() === 'RED' && t('numbers.lowQuality'),
                      ].filter(Boolean) as string[];
                      const problemCell = problems.length > 0 ? (
                        <span className="flex flex-col gap-0.5">
                          {problems.map((p) => <span key={p} className="text-foreground text-xs">{p}</span>)}
                          {n.accountIssueAt && <ConsoleDate value={n.accountIssueAt} relative className="text-muted-foreground text-xs" />}
                        </span>
                      ) : <span className="text-muted-foreground">-</span>;
                      const details: DetailItem[] = [
                        [t('numbers.columns.problem'), problemCell, 'md'],
                        [t('numbers.columns.via'), via, 'lg'],
                        [t('numbers.columns.quality'), quality, 'xl'],
                        [t('numbers.columns.tier'), tier, '2xl'],
                        [t('numbers.columns.wabaId'), <Code key="w">{n.wabaId}</Code>, '3xl'],
                        [t('numbers.columns.nameStatus'), nameStatus, '4xl'],
                        [t('numbers.columns.connectedAt'), <ConsoleDate key="c" value={n.connectedAt} />, '5xl'],
                        [t('numbers.columns.payment'), payment, '6xl'],
                        [t('numbers.columns.verification'), verification, '7xl'],
                        [t('numbers.columns.review'), review, '7xl'],
                      ];
                      return (
                        <Fragment key={n.id}>
                          <Tr joined={widestHide(details)} testId="whatsapp-number-row">
                            <Td><Link href={`/platform/tenants/${n.accountId}`} className="text-foreground font-medium hover:underline">{n.accountName}</Link></Td>
                            <Td>
                              <span className="flex flex-col">
                                <span className="text-foreground">{phone(n.displayPhoneNumber) ?? n.displayName ?? '-'}</span>
                                {phone(n.displayPhoneNumber) && n.displayName && <span className="text-muted-foreground text-xs">{n.displayName}</span>}
                              </span>
                            </Td>
                            <Td>
                              <span className="flex flex-wrap items-center gap-1.5">
                                <StatusPill tone={n.connected ? 'green' : 'red'}>{label('status', n.connected ? 'connected' : 'disconnected')}</StatusPill>
                                {n.hasProblem && n.connected && <StatusPill tone="amber">{t('numbers.needsLook')}</StatusPill>}
                              </span>
                            </Td>
                            <Td hide="lg">{via}</Td>
                            <Td hide="xl">{quality}</Td>
                            <Td hide="2xl">{tier}</Td>
                            <Td hide="4xl">{nameStatus}</Td>
                            <Td hide="md">{problemCell}</Td>
                            <Td hide="3xl"><Code>{n.wabaId}</Code></Td>
                            <Td hide="5xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={n.connectedAt} /></Td>
                            <Td hide="6xl" className={n.paymentMethodStatus === 'missing' ? 'text-amber-700 dark:text-amber-300' : undefined}>{payment}</Td>
                            <Td hide="7xl">{verification}</Td>
                            <Td hide="7xl">{review}</Td>
                          </Tr>
                          <DetailsRow colSpan={13} items={details} />
                        </Fragment>
                      );
                    })}
                  </tbody>
                </ConsoleTable>
                {data.truncated && <p className="text-footnote text-muted-foreground">{t('numbers.truncated', { count: data.numbers.length })}</p>}
              </>
            )}
          </section>

          <section className="flex flex-col gap-3" aria-labelledby="whatsapp-signups">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <h2 id="whatsapp-signups" className="text-title-3 text-foreground">{t('signups.title')}</h2>
              <Toggle checked={failures} onChange={setFailures}>{t('signups.failuresOnly')}</Toggle>
            </div>
            <p className="text-footnote text-muted-foreground -mt-1">{t('signups.hint')}</p>
            {data.signups.length === 0 ? (
              <ConsoleSection><p className="text-callout text-muted-foreground">{t(failures ? 'signups.noFailures' : 'signups.empty')}</p></ConsoleSection>
            ) : (
              <ConsoleTable label={t('signups.title')} testId="whatsapp-signups-table">
                <thead>
                  <tr>
                    <Th>{t('signups.columns.at')}</Th>
                    <Th>{t('signups.columns.workspace')}</Th>
                    <Th>{t('signups.columns.outcome')}</Th>
                    <Th hide="md">{t('signups.columns.failure')}</Th>
                    <Th hide="lg">{t('signups.columns.step')}</Th>
                    <Th hide="xl">{t('signups.columns.metaCode')}</Th>
                    <Th hide="2xl">{t('signups.columns.trace')}</Th>
                  </tr>
                </thead>
                <tbody>
                  {data.signups.map((s) => {
                    const metaCode = s.metaCode ? `${s.metaCode}${s.metaSubcode ? ` / ${s.metaSubcode}` : ''}` : null;
                    const details: DetailItem[] = [
                      [t('signups.columns.failure'), <Code key="f">{s.code}</Code>, 'md'],
                      [t('signups.columns.step'), <Code key="s">{s.step}</Code>, 'lg'],
                      [t('signups.columns.metaCode'), <Code key="m">{metaCode}</Code>, 'xl'],
                      [t('signups.columns.trace'), <Code key="t">{s.fbtraceId}</Code>, '2xl'],
                    ];
                    return (
                      <Fragment key={s.id}>
                        <Tr joined={widestHide(details)} testId="whatsapp-signup-row">
                          <Td className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={s.at} time /></Td>
                          <Td>
                            {s.accountId
                              ? <Link href={`/platform/tenants/${s.accountId}`} className="text-foreground hover:underline">{s.accountName ?? s.accountId}</Link>
                              : <span className="text-muted-foreground">-</span>}
                          </Td>
                          <Td>
                            <span className="flex flex-wrap items-center gap-1.5">
                              <StatusPill tone={s.outcome === 'connected' ? 'green' : 'red'}>{t(`signups.outcomes.${s.outcome}`)}</StatusPill>
                              {s.created && <span className="text-muted-foreground text-xs">{t('signups.newNumber')}</span>}
                              {s.attempt === 'retry' && <span className="text-muted-foreground text-xs">{t('signups.retry')}</span>}
                            </span>
                          </Td>
                          <Td hide="md"><Code>{s.code}</Code></Td>
                          <Td hide="lg"><Code>{s.step}</Code></Td>
                          <Td hide="xl"><Code>{metaCode}</Code></Td>
                          <Td hide="2xl"><Code>{s.fbtraceId}</Code></Td>
                        </Tr>
                        <DetailsRow colSpan={7} items={details} />
                      </Fragment>
                    );
                  })}
                </tbody>
              </ConsoleTable>
            )}
          </section>
        </>
      )}
    </div>
  );
}

export default function PlatformWhatsAppPage() {
  return <PlatformPermissionGate permission="health"><WhatsAppAccountsContent /></PlatformPermissionGate>;
}
