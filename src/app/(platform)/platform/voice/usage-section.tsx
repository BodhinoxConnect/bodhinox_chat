'use client';

// Voice health › Usage: AI phone calls of all workspaces per day of India time, in three tables to hold against
// the bills: the phone company, speech and AI, and our own charge (GET /api/platform/voice/usage; permission
// 'billing'). Works before the calling balance is switched on. What the numbers miss is said under them.
// Read-only. Counts, seconds and money only.

import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { DatePicker } from '@/components/ui/date-picker';
import type { PlatformVoiceUsageDay } from '@/types/platform';
import { indiaDay } from '../../_components/console-model';
import { ConsoleError, ConsoleTable, Facts, keyLabel, StatusMessage, TableSkeleton, Td, Th, Tr } from '../../_components/console-ui';
import { usePlatformData } from '../../_components/platform-api';
import { useRupees } from '../../_components/voice-money';

type Column = Exclude<keyof PlatformVoiceUsageDay, 'day' | 'notCharged'>;
const TABLES: { group: 'phone' | 'speech' | 'charge'; columns: Column[] }[] = [
  { group: 'phone', columns: ['providerCalls', 'providerSeconds', 'providerMinutes'] },
  { group: 'speech', columns: ['otherCalls', 'heardSeconds', 'characters', 'inputTokens', 'outputTokens', 'takenOver'] },
  { group: 'charge', columns: ['calls', 'ourSeconds', 'chargeableCalls', 'chargeableSeconds', 'costPaise', 'unpricedCalls', 'chargedCalls', 'chargedSeconds', 'chargedPaise'] },
];
const MONEY: readonly Column[] = ['costPaise', 'chargedPaise'];
const DAY_MS = 86_400_000;
const MAX_DAYS = 93;

export function UsageSection() {
  const t = useTranslations('Platform.voice.usage');
  const [range, setRange] = useState(() => ({ from: indiaDay(Date.now() - 6 * DAY_MS), to: indiaDay(Date.now()) }));
  const [today] = useState(range.to);
  const days = (Date.parse(range.to) - Date.parse(range.from)) / DAY_MS + 1;
  return (
    <section className="flex flex-col gap-4" aria-labelledby="voice-usage" data-testid="voice-usage">
      <div>
        <h2 id="voice-usage" className="text-title-3 text-foreground">{t('title')}</h2>
        <p className="text-footnote text-muted-foreground mt-1">{t('help')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <DatePicker label={t('from')} value={range.from} max={today} onChange={(from) => setRange((r) => ({ ...r, from }))} />
        <DatePicker label={t('to')} value={range.to} max={today} onChange={(to) => setRange((r) => ({ ...r, to }))} />
      </div>
      {days >= 1 && days <= MAX_DAYS ? <Report from={range.from} to={range.to} /> : <StatusMessage tone="error">{t('badRange')}</StatusMessage>}
    </section>
  );
}

function Report({ from, to }: { from: string; to: string }) {
  const t = useTranslations('Platform.voice.usage');
  const { data, error, retry } = usePlatformData<{ days: PlatformVoiceUsageDay[] }>(`/api/platform/voice/usage?from=${from}&to=${to}`);
  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />;
  if (!data) return <TableSkeleton columns={5} rows={7} />;
  return <UsageView days={data.days} />;
}

export function UsageView({ days }: { days: PlatformVoiceUsageDay[] }) {
  const t = useTranslations('Platform.voice.usage');
  const format = useFormatter();
  const rupees = useRupees();
  const total = (column: Column) => days.reduce((sum, day) => sum + day[column], 0);
  const show = (column: Column, value: number) => (MONEY.includes(column) ? rupees(value) : format.number(value));
  const reasons = new Map<string, number>();
  for (const day of days) for (const [reason, count] of Object.entries(day.notCharged)) reasons.set(reason, (reasons.get(reason) ?? 0) + count);
  return (
    <div className="flex flex-col gap-6">
      {TABLES.map(({ group, columns }) => (
        <div key={group} className="flex min-w-0 flex-col gap-2">
          <h3 className="text-headline text-foreground">{t(`groups.${group}`)}</h3>
          <p className="text-footnote text-muted-foreground">{t(`groupHelp.${group}`)}</p>
          <ConsoleTable label={t(`groups.${group}`)} testId={`voice-usage-${group}`}>
            <thead><tr><Th>{t('day')}</Th>{columns.map((column) => <Th key={column} align="right" wrap>{t(`columns.${column}`)}</Th>)}</tr></thead>
            <tbody>
              <Tr className="font-semibold" testId={`voice-usage-${group}-total`}>
                <Td>{t('total')}</Td>{columns.map((column) => <Td key={column} align="right">{show(column, total(column))}</Td>)}
              </Tr>
              {days.map((day) => (
                <Tr key={day.day}>
                  <Td className="whitespace-nowrap">{format.dateTime(new Date(`${day.day}T12:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' })}</Td>
                  {columns.map((column) => <Td key={column} align="right">{show(column, day[column])}</Td>)}
                </Tr>
              ))}
            </tbody>
          </ConsoleTable>
        </div>
      ))}
      <div className="flex flex-col gap-2" data-testid="voice-usage-not-charged">
        <h3 className="text-headline text-foreground">{t('notCharged')}</h3>
        {reasons.size === 0 ? <p className="text-callout text-muted-foreground">{t('allCharged')}</p>
          : <Facts columns={3} items={[...reasons].map(([reason, count]) => [t.has(`reasons.${reason}`) ? t(`reasons.${reason}`) : keyLabel(reason), format.number(count)])} />}
      </div>
      <div className="flex flex-col gap-2" data-testid="voice-usage-gaps">
        <h3 className="text-headline text-foreground">{t('gapsTitle')}</h3>
        <ul className="text-callout text-muted-foreground list-disc space-y-1 pl-5">
          <li>{t('gaps.takenOver', { count: total('takenOver') })}</li>
          <li>{t('gaps.deleted')}</li>
          <li>{t('gaps.kept')}</li>
        </ul>
      </div>
    </div>
  );
}
