'use client';

// Voice health › Pilot (ca3-f): the figures a pilot of AI phone calls is judged by, per workspace and language (GET /api/platform/voice/pilot;
// permission 'health'). Read-only. Rates and states come from the server; here they only get their words. Counts only: no phone number, no words.

import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Bdi } from '@/components/ui/bdi';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { VOICE_PILOT_DAYS, type PlatformVoicePilot, type PlatformVoicePilotLanguage, type PlatformVoicePilotWorkspace, type VoicePilotDays, type VoicePilotFigure,
  type VoicePilotState } from '@/types/platform';
import { ConsoleError, ConsoleSection, ConsoleTable, DetailsRow, Facts, StatusPill, TableSkeleton, Td, Th, Tr, type Tone } from '../../_components/console-ui';
import { usePlatformData } from '../../_components/platform-api';
import { buttonName, WorkspaceLink } from './lines-section';

const TONE: Record<VoicePilotState, Tone> = { good: 'green', below: 'amber', few: 'neutral' };

function State({ of }: { of: VoicePilotState }) {
  const t = useTranslations('Platform.voice.pilot.states');
  return <StatusPill tone={TONE[of]}>{t(of)}</StatusPill>;
}

export function PilotSection() {
  const t = useTranslations('Platform.voice.pilot');
  // 14: with 7 days the calls of last week's sheet drop out one by one during this week.
  const [days, setDays] = useState<VoicePilotDays>('14');
  const { data, error, retry } = usePlatformData<PlatformVoicePilot>(`/api/platform/voice/pilot?days=${days}`);
  return (
    <section className="flex min-w-0 flex-col gap-4" aria-labelledby="voice-pilot" data-testid="voice-pilot">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="voice-pilot" className="text-title-3 text-foreground">{t('title')}</h2>
        <SegmentedControl<VoicePilotDays> aria-label={t('period')} value={days} onValueChange={setDays}
          options={VOICE_PILOT_DAYS.map((value) => ({ value, label: t('days', { count: Number(value) }) }))} />
      </div>
      <ul className="text-footnote text-muted-foreground list-disc space-y-1 ps-5">
        {(['period', 'few', 'sheet', 'language'] as const).map((key) => <li key={key}>{t(`help.${key}`)}</li>)}
      </ul>
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />
        : !data ? <TableSkeleton columns={4} rows={8} />
          : <PilotView data={data} />}
    </section>
  );
}

export function PilotView({ data }: { data: PlatformVoicePilot }) {
  const t = useTranslations('Platform.voice.pilot');
  return (
    <>
      {!data.linesOn && (
        <p data-testid="voice-pilot-off" className="text-callout flex gap-2.5 rounded-control border border-amber-500/30 bg-amber-500/8 px-3 py-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          {t('switchedOff')}
        </p>
      )}
      {data.workspaces.length === 0 ? <ConsoleSection><p className="text-callout text-muted-foreground">{t('empty')}</p></ConsoleSection>
        : data.workspaces.map((workspace) => <Workspace key={workspace.accountId} of={workspace} />)}
    </>
  );
}

function Workspace({ of }: { of: PlatformVoicePilotWorkspace }) {
  const t = useTranslations('Platform.voice.pilot');
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="voice-pilot-workspace">
      <h3 className="text-headline"><WorkspaceLink of={of} /></h3>
      <Facts items={[
        [t('complaints.label'), (
          <span key="c" className="flex flex-col items-start gap-1.5" data-testid="voice-pilot-complaints">
            {t('complaints.counts', { operator: of.complaintsOperator, authority: of.complaintsAuthority })}
            <span className="text-muted-foreground text-xs">{t('complaints.target')}</span>
            <State of={of.complaintsState} />
          </span>
        )],
        [t('otherOptOuts'), t('optOuts', { voice: of.optOutsVoiceOther, key: of.optOutsKeyOther })],
      ]} />
      {of.languages.length === 0 && <p className="text-callout text-muted-foreground">{t('noCalls')}</p>}
      {of.languages.map((language) => <Language key={language.language ?? ''} of={language} workspace={of.accountName} />)}
    </div>
  );
}

function Language({ of, workspace }: { of: PlatformVoicePilotLanguage; workspace: string }) {
  const t = useTranslations('Platform.voice.pilot');
  const tLanguages = useTranslations('Voice.agentCalls.languages');
  const format = useFormatter();
  const name = of.language === null ? t('noLanguage') : tLanguages.has(of.language as 'te-IN') ? tLanguages(of.language as 'te-IN') : of.language;
  const amount = (figure: VoicePilotFigure['figure'], value: number) => (figure === 'delayP50' || figure === 'delayP95'
    ? t('seconds', { value: format.number(value / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 3 }) })
    : format.number(value / 100, { style: 'percent', maximumFractionDigits: 1 }));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="text-callout text-foreground font-semibold"><Bdi>{name}</Bdi> <span className="text-muted-foreground font-normal">{t('calls', { count: of.calls })}</span></h4>
      <ConsoleTable label={buttonName(name, workspace)} testId="voice-pilot-table">
        <thead><tr><Th>{t('columns.figure')}</Th><Th>{t('columns.result')}</Th><Th hide="lg">{t('columns.target')}</Th><Th>{t('columns.state')}</Th></tr></thead>
        <tbody>
          {of.figures.map(({ figure, value, target, part, of: whole, state }) => {
            const goal = t(`targets.${figure}`, { value: amount(figure, target) });
            return [
              <Tr key={figure} joined="lg" testId={`voice-pilot-${figure}`}>
                <Td>
                  <span className="flex flex-col gap-0.5">
                    {t(`figures.${figure}`)}
                    <span className="text-muted-foreground text-xs">{t(`sources.${figure}`)}</span>
                  </span>
                </Td>
                <Td>
                  <span className="flex flex-col gap-0.5">
                    <span className="text-foreground font-medium">{value === null ? t('noValue') : amount(figure, value)}</span>
                    <span className="text-muted-foreground text-xs">{t(`counts.${figure}`, { part, of: whole })}</span>
                    {figure === 'optOut' && <span className="text-muted-foreground text-xs">{t('listed', { entries: t('optOuts', { voice: of.optOutsVoice, key: of.optOutsKey }) })}</span>}
                    {figure === 'minutes' && (of.timedCalls < of.calls || of.providerCalls < of.calls) && (
                      <span className="text-xs text-amber-700 dark:text-amber-300">{t('missing', { ours: of.calls - of.timedCalls, theirs: of.calls - of.providerCalls, calls: of.calls })}</span>
                    )}
                  </span>
                </Td>
                <Td hide="lg">{goal}</Td>
                <Td><State of={state} /></Td>
              </Tr>,
              <DetailsRow key={`${figure}-more`} colSpan={4} items={[[t('columns.target'), goal, 'lg']]} />,
            ];
          })}
        </tbody>
      </ConsoleTable>
    </div>
  );
}
