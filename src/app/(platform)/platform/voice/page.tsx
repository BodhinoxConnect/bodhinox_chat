'use client';

// Console: Voice health (AI phone calls). How well Plivo's call records are read, the lines, what
// happened to the calls of the last 24 hours and 7 days, how fast the agent answered, and the calls
// that need a look. Without a working check nothing is shown in green: "no problem found" means little
// when we could not ask. That part needs the 'health' permission and is read-only. Below it, for 'billing',
// the price of a call's minute and the usage to compare with the bills (price-section.tsx, usage-section.tsx).
// Ids, codes and counts only: never a phone number, a contact, a spoken word or a token.
// ca3-b: the tab Lines (?tab=lines): phone lines of other workspaces for 'voice_lines' (lines-section.tsx), and their rent price for 'billing'.
// ca3-d1: the tab Complaints (?tab=complaints; 'health'): complaints about AI calls of every workspace (complaints-section.tsx).
// ca3-f: the tab Pilot (?tab=pilot; 'health'): the figures a pilot is judged by (pilot-section.tsx).

import { Fragment, Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { SegmentedControl } from '@/components/ui/segmented-control';
import type { PlatformVoiceCheckState, PlatformVoiceHealth, PlatformVoiceProblemRow, PlatformVoiceWindow } from '@/types/platform';
import { platformApi } from '../../_components/platform-api';
import { PlatformPermissionGate, usePlatformCan } from '../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, DetailsRow, Facts, keyLabel, StatusPill,
  TableSkeleton, Td, Th, Tr, widestHide, type DetailItem, type Tone,
} from '../../_components/console-ui';
import { ComplaintsSection } from './complaints-section';
import { LinesSection } from './lines-section';
import { PilotSection } from './pilot-section';
import { PriceSection } from './price-section';
import { UsageSection } from './usage-section';

const CHECK_TONE: Record<PlatformVoiceCheckState, Tone> = { ok: 'green', late: 'amber', error: 'red', not_connected: 'neutral' };

/** The counts, in groups; `look` = a number above zero needs a look. */
const COUNT_GROUPS: { group: 'result' | 'checked' | 'missedByUs' | 'refused'; rows: { key: keyof PlatformVoiceWindow; look?: boolean }[] }[] = [
  { group: 'result', rows: [{ key: 'completed' }, { key: 'missed' }, { key: 'failed' }, { key: 'unknown', look: true }] },
  { group: 'checked', rows: [{ key: 'confirmed' }, { key: 'notConfirmed', look: true }, { key: 'cannotCheck' }, { key: 'settledLater' },
    { key: 'disagrees', look: true }, { key: 'durationGap', look: true }] },
  { group: 'missedByUs', rows: [{ key: 'unseenExpected', look: true }, { key: 'unseenOther' }, { key: 'ambiguous', look: true }] },
  { group: 'refused', rows: [{ key: 'busy', look: true }, { key: 'indiaBlock', look: true }] },
];

const KIND_TONE: Record<PlatformVoiceProblemRow['kind'], Tone> = {
  not_confirmed: 'red', unseen: 'red', india_block: 'red', busy: 'amber', ambiguous: 'amber', disagrees: 'amber', duration_gap: 'amber', unknown: 'amber',
};

const Code = ({ children }: { children: string | number | null }) =>
  (children === null ? <span className="text-muted-foreground">-</span> : <span className="font-mono text-xs break-all">{children}</span>);

function CheckSection({ data }: { data: PlatformVoiceHealth }) {
  const t = useTranslations('Platform.voice');
  const { summary, check } = data;
  const error = summary.lastError && (t.has(`errors.${summary.lastError}`) ? t(`errors.${summary.lastError}`) : keyLabel(summary.lastError));
  return (
    <ConsoleSection title={t('check.title')} description={t(`check.hints.${check}`)} testId="voice-check"
      action={<StatusPill tone={CHECK_TONE[check]}>{t(`check.states.${check}`)}</StatusPill>}>
      <Facts columns={3} items={[
        [t('check.readTo'), summary.readTo ? <ConsoleDate key="r" value={summary.readTo} time /> : t('check.never')],
        [t('check.lastOk'), summary.lastOkAt ? <ConsoleDate key="o" value={summary.lastOkAt} relative /> : t('check.never')],
        [t('check.lastError'), error ? <span key="e">{error} (<ConsoleDate value={summary.lastErrorAt} relative />)</span> : t('check.none')],
        [t('check.lastWebhook'), summary.lastWebhookAt ? <ConsoleDate key="w" value={summary.lastWebhookAt} relative /> : t('check.noWebhook')],
        [t('check.lines'), t('check.lineCounts', summary.lines)],
        [t('check.liveNow'), summary.liveNow],
      ]} />
    </ConsoleSection>
  );
}

function CountsTable({ data }: { data: PlatformVoiceHealth }) {
  const t = useTranslations('Platform.voice.counts');
  const format = useFormatter();
  const { day, week } = data.summary;
  const cell = (value: number, look?: boolean) =>
    <span className={look && value > 0 ? 'font-semibold text-amber-700 dark:text-amber-300' : value > 0 ? 'text-foreground' : 'text-muted-foreground/70'}>{format.number(value)}</span>;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="voice-counts">
      <h2 id="voice-counts" className="text-title-3 text-foreground">{t('title')}</h2>
      <ConsoleTable label={t('title')} testId="voice-counts-table">
        <thead>
          <tr><Th>{t('calls')}</Th><Th align="right">{t('day')}</Th><Th align="right">{t('week')}</Th></tr>
        </thead>
        <tbody>
          {COUNT_GROUPS.map(({ group, rows }) => (
            <Fragment key={group}>
              <tr><th scope="colgroup" colSpan={3} className="text-footnote text-muted-foreground bg-card-2 px-4 py-2 text-left font-semibold">{t(`groups.${group}`)}</th></tr>
              {rows.map(({ key, look }) => (
                <Tr key={key} testId={`voice-count-${key}`}>
                  <Td>{t(`rows.${key}`)}</Td>
                  <Td align="right">{cell(day[key], look)}</Td>
                  <Td align="right">{cell(week[key], look)}</Td>
                </Tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </ConsoleTable>
    </section>
  );
}

function ReplySection({ data }: { data: PlatformVoiceHealth }) {
  const t = useTranslations('Platform.voice.reply');
  const format = useFormatter();
  const { calls, p50Ms, p95Ms } = data.summary.reply;
  const seconds = (ms: number | null) => (ms === null ? '-' : t('seconds', { value: format.number(ms / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) }));
  return (
    <ConsoleSection title={t('title')} description={t('hint')} testId="voice-reply">
      {calls === 0 ? <p className="text-callout text-muted-foreground">{t('empty')}</p>
        : <Facts columns={3} items={[[t('p50'), seconds(p50Ms)], [t('p95'), seconds(p95Ms)], [t('calls'), format.number(calls)]]} />}
    </ConsoleSection>
  );
}

function Problems({ data }: { data: PlatformVoiceHealth }) {
  const t = useTranslations('Platform.voice.problems');
  const { problems, check } = data;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="voice-problems">
      <h2 id="voice-problems" className="text-title-3 text-foreground">{t('title')}</h2>
      <p className="text-footnote text-muted-foreground -mt-1">{t('hint')}</p>
      {problems.length === 0 ? (
        <ConsoleSection testId="voice-no-problems">
          <p className="text-callout text-muted-foreground flex items-center gap-2">
            {check === 'ok'
              ? <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
              : <AlertTriangle className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />}
            {t(check === 'ok' ? 'empty' : 'emptyUnchecked')}
          </p>
        </ConsoleSection>
      ) : (
        <>
          <ConsoleTable label={t('title')} testId="voice-problems-table">
            <thead>
              <tr>
                <Th>{t('columns.at')}</Th>
                <Th hide="sm">{t('columns.workspace')}</Th>
                <Th>{t('columns.kind')}</Th>
                <Th hide="lg">{t('columns.code')}</Th>
                <Th hide="xl">{t('columns.state')}</Th>
                <Th hide="4xl">{t('columns.callId')}</Th>
                <Th hide="6xl">{t('columns.providerId')}</Th>
              </tr>
            </thead>
            <tbody>
              {problems.map((p) => {
                const workspace = p.accountId
                  ? <Link href={`/platform/tenants/${p.accountId}`} className="text-foreground font-medium hover:underline">{p.accountName ?? p.accountId}</Link>
                  : <span className="text-muted-foreground">-</span>;
                const state = p.callStatus ? (t.has(`states.${p.callStatus}`) ? t(`states.${p.callStatus}`) : keyLabel(p.callStatus)) : t('noRow');
                const details: DetailItem[] = [
                  [t('columns.workspace'), workspace, 'sm'],
                  [t('columns.code'), <Code key="c">{p.providerCode}</Code>, 'lg'],
                  [t('columns.state'), state, 'xl'],
                  [t('columns.callId'), <Code key="i">{p.callId}</Code>, '4xl'],
                  [t('columns.providerId'), <Code key="u">{p.callUuid}</Code>, '6xl'],
                ];
                return (
                  <Fragment key={`${p.kind}:${p.callId ?? ''}:${p.callUuid ?? ''}`}>
                    <Tr joined={widestHide(details)} testId="voice-problem-row">
                      <Td className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={p.at} time /></Td>
                      <Td hide="sm">{workspace}</Td>
                      <Td>
                        <span className="flex flex-col gap-0.5">
                          <StatusPill tone={p.kind === 'unseen' && p.rowExpected !== true ? 'neutral' : KIND_TONE[p.kind]}>{t(`kinds.${p.kind}`)}</StatusPill>
                          {p.kind === 'unseen' && (
                            <span className="text-muted-foreground text-xs">
                              {t(p.answered ? 'answered' : 'notAnswered')}, {t(p.rowExpected ? 'expected' : 'notExpected')}
                            </span>
                          )}
                        </span>
                      </Td>
                      <Td hide="lg"><Code>{p.providerCode}</Code></Td>
                      <Td hide="xl">{state}</Td>
                      <Td hide="4xl"><Code>{p.callId}</Code></Td>
                      <Td hide="6xl"><Code>{p.callUuid}</Code></Td>
                    </Tr>
                    <DetailsRow colSpan={7} items={details} />
                  </Fragment>
                );
              })}
            </tbody>
          </ConsoleTable>
          {data.truncated && <p className="text-footnote text-muted-foreground">{t('truncated', { count: problems.length })}</p>}
        </>
      )}
    </section>
  );
}

function VoiceHealthContent() {
  const t = useTranslations('Platform.voice');
  const [data, setData] = useState<PlatformVoiceHealth | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => platformApi<PlatformVoiceHealth>('/api/platform/voice').then(setData, () => setFailed(true)), []);
  useEffect(() => { void load(); }, [load]);

  return (
    <>
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(); }} />}
      {!data && !failed && (
        <>
          <CardSkeleton count={1} lines={3} />
          <TableSkeleton columns={3} rows={6} />
        </>
      )}
      {data && (
        <>
          <CheckSection data={data} />
          {!data.hasCalls
            ? <ConsoleSection testId="voice-no-calls"><p className="text-callout text-muted-foreground">{t('noCalls')}</p></ConsoleSection>
            : (
              <>
                <CountsTable data={data} />
                <ReplySection data={data} />
                <Problems data={data} />
              </>
            )}
        </>
      )}
    </>
  );
}

function VoicePage() {
  const t = useTranslations('Platform.voice');
  const health = usePlatformCan('health');
  const billing = usePlatformCan('billing');
  const canLines = usePlatformCan('voice_lines');
  const router = useRouter();
  const asked = useSearchParams().get('tab');
  const tab = asked === 'lines' || ((asked === 'complaints' || asked === 'pilot') && health) ? asked : 'calls';
  return (
    <PlatformPermissionGate permission={billing ? 'billing' : 'health'}>
      <div className="flex flex-col gap-6" data-support-area="platform.voice">
        <ConsolePageHeader title={t('title')} audited={tab !== 'pilot' && (tab !== 'calls' || !health)}
          description={t(tab === 'complaints' ? 'complaints.intro' : tab === 'pilot' ? 'pilot.intro' : tab === 'lines' ? (canLines ? 'lines.intro' : 'lines.billingIntro') : health ? 'intro' : 'billingIntro')}>
          <SegmentedControl<typeof tab> aria-label={t('tabs.label')} value={tab}
            onValueChange={(next) => router.replace(`/platform/voice${next === 'calls' ? '' : `?tab=${next}`}`)}
            options={[{ value: 'calls', label: t('tabs.calls') }, { value: 'lines', label: t('tabs.lines') },
              ...(health ? [{ value: 'complaints' as const, label: t('tabs.complaints') }, { value: 'pilot' as const, label: t('tabs.pilot') }] : [])]} />
        </ConsolePageHeader>
        {tab === 'complaints' ? <ComplaintsSection /> : tab === 'pilot' ? <PilotSection /> : tab === 'lines' ? <>{canLines && <LinesSection />}{billing && <PriceSection item="numberPrice" />}</>
          : <>{health && <VoiceHealthContent />}{billing && <><PriceSection /><UsageSection /></>}</>}
      </div>
    </PlatformPermissionGate>
  );
}

export default function PlatformVoicePage() {
  return <Suspense><VoicePage /></Suspense>;
}
