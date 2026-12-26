'use client';

/**
 * Heading and filters of the analytics tabs: the tab's title, the range
 * (Today, 7, 30 or 90 days as one switch, then one menu for a calendar period
 * or custom dates picked in a validated popover under that menu), the channel menu and the
 * WhatsApp number filter, then a caption naming the range shown and what it
 * is compared with.
 */

import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { usePathname } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { Check } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { Popover, PopoverContent } from '@/components/ui/popover';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { NONE, NumberFilter, filterTrigger, type Preset } from '@/components/analytics/range-picker';
import { customRangeIssue } from '@/lib/analytics/saved-report-shape';
import { useAnalyticsFilters } from './context';
import { DatePicker } from '@/components/ui/date-picker';
import { cn } from '@/lib/utils';

const QUICK: Exclude<Preset, 'custom'>[] = ['today', '7d', '30d', '90d'];
const CALENDAR: Exclude<Preset, 'custom'>[] = ['this_week', 'last_week', 'this_month', 'last_month'];
/** The period menu's item that opens the custom dates popover (it never becomes the menu's value). */
const PICK_DATES = '__pick_dates';
/** Presets whose range ends today (so the shown end day is the workspace's today). */
const ENDS_TODAY = new Set(['today', '7d', '30d', '90d', 'this_week', 'this_month']);
export type AnalyticsTab = 'overview' | 'custom' | 'conversations' | 'team' | 'campaigns' | 'failures' | 'calls' | 'webchat' | 'messageLog' | 'sales' | 'spend';

export function tabOf(pathname: string): AnalyticsTab {
  const sub = pathname.split('/')[2];
  if (sub === 'message-log') return 'messageLog';
  return sub === 'custom' || sub === 'conversations' || sub === 'team' || sub === 'campaigns' || sub === 'failures' || sub === 'calls' || sub === 'webchat' || sub === 'sales' || sub === 'spend' ? sub : 'overview';
}

/** Today in the browser's zone, YYYY-MM-DD (the server clamps to the workspace's today). */
function browserToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Custom dates, in a popover anchored to the period menu (no page-dimming dialog). */
export function CustomRangePopover({ anchor, open, onOpenChange, initial, today, onApply }: {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: { from?: string; to?: string };
  today: string;
  onApply: (from: string, to: string) => void;
}) {
  const t = useTranslations('Analytics.insights.custom');
  const tr = useTranslations('Analytics.range');
  const [from, setFrom] = useState(initial.from ?? '');
  const [to, setTo] = useState(initial.to ?? '');
  const [error, setError] = useState<string | null>(null);
  const apply = (event: React.FormEvent) => {
    event.preventDefault();
    const issue = customRangeIssue(from, to, today);
    if (issue) {
      setError(t(`errors.${issue}`));
      return;
    }
    onApply(from, to);
    onOpenChange(false);
  };
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverContent anchor={anchor} align="end" finalFocus={anchor} aria-labelledby="analytics-custom-title"
        className="w-[min(24rem,calc(100vw-2rem))] gap-0 p-4">
        <form onSubmit={apply} noValidate className="grid gap-4">
          <div className="grid gap-1">
            <h2 id="analytics-custom-title" className="text-[15px] font-semibold text-foreground">{t('title')}</h2>
            <p className="text-[13px] text-muted-foreground">{t('description')}</p>
          </div>
          <div className="grid gap-3 min-[480px]:grid-cols-2">
            <label className="grid gap-1 text-xs font-medium text-muted-foreground">
              {tr('from')}
              <DatePicker label={tr('from')} value={from} onChange={(v) => { setFrom(v); setError(null); }} max={today} invalid={Boolean(error)} variant="field" />
            </label>
            <label className="grid gap-1 text-xs font-medium text-muted-foreground">
              {tr('to')}
              <DatePicker label={tr('to')} value={to} onChange={(v) => { setTo(v); setError(null); }} max={today} invalid={Boolean(error)} variant="field" />
            </label>
          </div>
          {error && <p role="alert" className="text-xs font-medium text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('cancel')}</Button>
            <Button type="submit">{tr('apply')}</Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

type Hidden = 'channel' | 'number' | 'compare';

/** The filters in one row; from lg up it stays at the top while the page scrolls. `hide` leaves out what a screen cannot filter by. */
export function FilterBar({ hide = [], children }: { hide?: Hidden[]; children?: ReactNode }) {
  const t = useTranslations('Analytics.insights');
  const tk = useTranslations('Analytics.kit');
  const tr = useTranslations('Analytics.range');
  const tc = useTranslations('Analytics.channel');
  const day = useDay();
  const { range, setRange, channel, setChannel, number, setNumber, numbers, compare, setCompare, shown } = useAnalyticsFilters();
  const [customOpen, setCustomOpen] = useState(false);
  const [stuck, setStuck] = useState(false);
  const periodRef = useRef<HTMLButtonElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!topRef.current) return;
    const observer = new IntersectionObserver(([entry]) => setStuck(!entry.isIntersecting));
    observer.observe(topRef.current);
    return () => observer.disconnect();
  }, []);
  const custom = range.preset === 'custom';
  const customLabel = custom && range.from && range.to ? (range.from === range.to ? day(range.from) : `${day(range.from)} – ${day(range.to)}`) : tr('custom');
  const today = shown?.range.endDay && ENDS_TODAY.has(shown.range.preset ?? '') ? shown.range.endDay : browserToday();

  // One menu for the longer periods: a calendar period, or custom dates (the popover). Custom dates show as the
  // menu's value; "Custom dates" stays in the list so they can be changed again.
  const periodPick = custom ? 'custom' : CALENDAR.includes(range.preset as (typeof CALENDAR)[number]) ? range.preset : NONE;

  return (
    <>
      <div ref={topRef} aria-hidden className="mb-0 h-px" />
      {/* The scroll area keeps its padding above a sticking bar, so the bar moves up by that much and spans the full width. */}
      <div className={cn(
        'z-20 flex flex-wrap items-center gap-2 lg:sticky lg:mb-1 lg:-top-6 lg:-mx-6 lg:border-b lg:px-6 lg:py-2.5 xl:-top-8 xl:-mx-9 xl:px-9',
        stuck ? 'material-chrome lg:border-border' : 'lg:border-transparent',
      )} data-support-area="analytics.header">
        <SegmentedControl
          aria-label={tr('label')}
          value={range.preset}
          onValueChange={(preset) => setRange({ preset })}
          options={QUICK.map((preset) => ({ value: preset, label: tr(preset) }))}
          className="w-full min-[761px]:w-auto max-[360px]:[&_button]:px-2"
        />
        <Select value={periodPick} onValueChange={(v) => {
          if (v === PICK_DATES) { setCustomOpen(true); return; }
          const preset = v as (typeof CALENDAR)[number];
          if (CALENDAR.includes(preset)) setRange({ preset });
        }}>
          <SelectTrigger ref={periodRef} aria-label={tr('calendarLabel')} className={`${filterTrigger} ${custom ? 'border-primary text-foreground' : ''}`}>
            <SelectValue>{(v: string) => (v === NONE ? tr('calendar') : v === 'custom' ? customLabel : tr(v as (typeof CALENDAR)[number]))}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>{tr('calendar')}</SelectItem>
            {CALENDAR.map((preset) => <SelectItem key={preset} value={preset}>{tr(preset)}</SelectItem>)}
            {custom && <SelectItem value="custom">{customLabel}</SelectItem>}
            <SelectItem value={PICK_DATES}>{t('custom.title')}</SelectItem>
          </SelectContent>
        </Select>
        {!hide.includes('channel') && <Select value={channel || NONE} onValueChange={(v) => setChannel(!v || v === NONE ? '' : (v as typeof channel))}>
          <SelectTrigger aria-label={tc('label')} className={filterTrigger}>
            <SelectValue>{(v: string) => (v === NONE ? tc('all') : tc(v as 'whatsapp' | 'instagram'))}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>{tc('all')}</SelectItem>
            <SelectItem value="whatsapp">{tc('whatsapp')}</SelectItem>
            <SelectItem value="instagram">{tc('instagram')}</SelectItem>
          </SelectContent>
        </Select>}
        {!hide.includes('number') && <NumberFilter numbers={numbers} value={number} onChange={setNumber} />}
        {!hide.includes('compare') && <Button type="button" variant="outline" aria-pressed={compare} onClick={() => setCompare(!compare)}
          className="min-h-11 font-normal sm:min-h-9">
          <Check aria-hidden className={cn('size-4 text-primary', !compare && 'opacity-0')} />
          {tk('compare')}
        </Button>}
        {children}
      </div>
      {customOpen && (
        <CustomRangePopover
          anchor={periodRef}
          open={customOpen}
          onOpenChange={setCustomOpen}
          initial={{ from: range.from ?? shown?.range.startDay, to: range.to ?? shown?.range.endDay }}
          today={today}
          onApply={(from, to) => setRange({ preset: 'custom', from, to })}
        />
      )}
    </>
  );
}

function useDay() {
  const format = useFormatter();
  return (d: string) => format.dateTime(new Date(`${d}T00:00:00Z`), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** The days shown, the channel (left out where a screen has none), and the days they are compared with. */
export function RangeCaption({ channelName }: { channelName?: string }) {
  const t = useTranslations('Analytics.insights');
  const day = useDay();
  const { shown, compare } = useAnalyticsFilters();
  if (!shown) return null;
  return (
    <p className="text-[13px] text-muted-foreground" aria-live="polite">
      {channelName
        ? t('caption', { from: day(shown.range.startDay), to: day(shown.range.endDay), channel: channelName })
        : t('captionDays', { from: day(shown.range.startDay), to: day(shown.range.endDay) })}
      {compare && shown.previousRange ? ` ${t('comparedWith', { from: day(shown.previousRange.startDay), to: day(shown.previousRange.endDay) })}` : ''}
    </p>
  );
}

const IN_TABS: string[] = ['overview', 'custom', 'conversations', 'campaigns', 'team', 'sales', 'spend'];

export function AnalyticsHeader() {
  const t = useTranslations('Analytics.insights');
  const tc = useTranslations('Analytics.channel');
  const tab = tabOf(usePathname());
  const { channel } = useAnalyticsFilters();
  // Calls are WhatsApp only (v2.0-f): no channel menu, the number filter always, WhatsApp in the caption.
  // Website chat (v1.2-w8): neither the channel menu nor the number filter applies. Failures and the log have no period before.
  // Sales (backlog 319) counts leads of one pipeline: only the period applies. Spend (backlog 321) shows every number: the same.
  const hide: Hidden[] = tab === 'sales' || tab === 'spend' ? ['channel', 'number', 'compare'] : tab === 'webchat' ? ['channel', 'number'] : tab === 'calls' ? ['channel']
    : tab === 'failures' || tab === 'messageLog' ? (channel === 'instagram' ? ['compare', 'number'] : ['compare']) : channel === 'instagram' ? ['number'] : [];
  return (
    <>
      {/* The tabs in the bar already name these; the other pages have no tab, so from lg only they show a title. */}
      {IN_TABS.includes(tab)
        ? <PageHeader title={t(`tabs.${tab}.title`)} className="mb-0 lg:sr-only" />
        : <PageHeader title={t(`tabs.${tab}.title`)} subtitle={t(`tabs.${tab}.description`)} className="mb-0" />}
      <FilterBar hide={hide} />
      <RangeCaption channelName={tab === 'sales' ? undefined : tab === 'spend' ? tc('whatsapp') : tab === 'webchat' ? tc('webchat') : tab === 'calls' ? tc('whatsapp') : channel ? tc(channel) : tc('all')} />
    </>
  );
}
