'use client';

/**
 * The analytics tabs' shared filters (range, channel, WhatsApp number) and the
 * range the last report resolved, kept by the /analytics layout so moving
 * between Overview, Conversations, Team and Campaigns keeps them. Also what the
 * server allows here (GET /api/analytics/options) and the member's own choice of
 * first reply measure, which starts at the workspace default (v3.0-e).
 */

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

import { rangeParams, type RangeValue } from '@/components/analytics/range-picker';
import { reportQuery, useReport } from '@/components/analytics/shared';
import type { ReplyMeasure, ReplyTimeInfo } from '@/lib/analytics/reply-time-config';
import type { ChannelFilterValue } from '@/components/analytics/channel-filter';

export interface ShownRange {
  range: { preset?: string; startDay: string; endDay: string; days: number; timezone?: string };
  previousRange?: { startDay: string; endDay: string } | null;
}

export type ReplyTimeOptions = ReplyTimeInfo & { canEdit: boolean };
export interface AnalyticsOptions {
  /** Excel files and chart pictures are on. */
  xlsx: boolean;
  /** Null while the business-hours measure is off. */
  replyTime: ReplyTimeOptions | null;
  /** Two versions of a flow can be compared (backlog 316); missing while the switch is off. */
  flowReports?: true;
  /** Availability per person is offered (backlog 315); missing while the switch is off. */
  teamReports?: true;
}

interface AnalyticsFilters {
  range: RangeValue;
  setRange: (value: RangeValue) => void;
  channel: ChannelFilterValue;
  setChannel: (value: ChannelFilterValue) => void;
  number: string;
  setNumber: (value: string) => void;
  numbers: { id: string; label: string | null; isDefault: boolean }[];
  setNumbers: (value: { id: string; label: string | null; isDefault: boolean }[]) => void;
  /** Show changes and "before" lines against the equal period before. Client only: it changes no request. */
  compare: boolean;
  setCompare: (value: boolean) => void;
  shown: ShownRange | null;
  setShown: (value: ShownRange | null) => void;
  /** The range only, for reports that take no filters. */
  rangeQuery: string;
  /** Range, channel and number. */
  query: string;
  /** Range and channel (no number): campaign and automation figures. */
  channelQuery: string;
  /** Null until loaded (or when it could not be): everything optional stays hidden. */
  options: AnalyticsOptions | null;
  /** The saved setting, as the server returned it. */
  setReplyTime: (value: ReplyTimeOptions) => void;
  /** This workspace has business-hours reply times to show. */
  measuring: boolean;
  /** The first reply measure this member sees; always 'clock' while not measuring. */
  measure: ReplyMeasure;
  setMeasure: (value: ReplyMeasure) => void;
}

const Context = createContext<AnalyticsFilters | null>(null);

/** The period and the compare switch, kept for this visit so Store and the /analytics screens share them. Written in the browser only. */
const remembered: { range: RangeValue; compare: boolean } = { range: { preset: '30d' }, compare: true };

export function AnalyticsFiltersProvider({ children }: { children: ReactNode }) {
  const [range, setRangeState] = useState<RangeValue>(remembered.range);
  const [compare, setCompareState] = useState(remembered.compare);
  const [channel, setChannel] = useState<ChannelFilterValue>('');
  const [number, setNumber] = useState('');
  const [numbers, setNumbers] = useState<AnalyticsFilters['numbers']>([]);
  const [shown, setShown] = useState<ShownRange | null>(null);
  const loaded = useReport<AnalyticsOptions>('options', '').data;
  const [savedReplyTime, setReplyTime] = useState<ReplyTimeOptions | null>(null);
  const [chosen, setMeasure] = useState<ReplyMeasure | null>(null);
  const value = useMemo<AnalyticsFilters>(() => {
    const params = rangeParams(range);
    const whatsappNumber = channel === 'instagram' ? '' : number;
    const replyTime = loaded?.replyTime ? savedReplyTime ?? loaded.replyTime : null;
    const measuring = Boolean(replyTime?.since);
    return {
      range, channel, setChannel, number, setNumber, numbers, setNumbers, compare, shown, setShown,
      setRange: (next) => { remembered.range = next; setRangeState(next); },
      setCompare: (next) => { remembered.compare = next; setCompareState(next); },
      rangeQuery: reportQuery(params),
      query: reportQuery({ ...params, channel, number: whatsappNumber }),
      channelQuery: reportQuery({ ...params, channel }),
      options: loaded ? { ...loaded, replyTime } : null, setReplyTime, measuring,
      measure: measuring ? chosen ?? replyTime!.defaultMeasure : 'clock', setMeasure,
    };
  }, [range, channel, number, numbers, compare, shown, loaded, savedReplyTime, chosen]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Whether chart cards offer "Download picture"; false outside the analytics pages. */
export function useChartPictures(): boolean {
  return useContext(Context)?.options?.xlsx === true;
}

export function useAnalyticsFilters(): AnalyticsFilters {
  const value = useContext(Context);
  if (!value) throw new Error('useAnalyticsFilters needs AnalyticsFiltersProvider');
  return value;
}
