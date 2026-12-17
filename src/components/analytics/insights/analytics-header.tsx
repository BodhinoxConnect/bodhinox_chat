'use client';

/**
 * Heading and filters of the analytics tabs: the tab's title, the range
 * (Today, 7, 30 or 90 days as one switch, then one menu for a calendar period
 * or custom dates picked in a validated popover under that menu), the channel menu and the
 * WhatsApp number filter, then a caption naming the range shown and what it
 * is compared with.
 */

import { useRef, useState, type RefObject } from 'react';
import { usePathname } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { Popover, PopoverContent } from '@/components/ui/popover';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { NONE, NumberFilter, filterTrigger, type Preset } from '@/components/analytics/range-picker';
import { customRangeIssue } from '@/lib/analytics/saved-report-shape';
import { useAnalyticsFilters } from './context';

const QUICK: Exclude<Preset, 'custom'>[] = ['today', '7d', '30d', '90d'];
const CALENDAR: Exclude<Preset, 'custom'>[] = ['this_week', 'last_week', 'this_month', 'last_month'];
/** The period menu's item that opens the custom dates popover (it never becomes the menu's value). */
const PICK_DATES = '__pick_dates';
/** Presets whose range ends today (so the shown end day is the workspace's today). */
const ENDS_TODAY = new Set(['today', '7d', '30d', '90d', 'this_week', 'this_month']);
export type AnalyticsTab = 'overview' | 'conversations' | 'team' | 'campaigns' | 'failures' | 'calls' | 'webchat' | 'messageLog';

export function tabOf(pathname: string): AnalyticsTab {
  const sub = pathname.split('/')[2];
  if (sub === 'message-log') return 'messageLog';
  return sub === 'conversations' || sub === 'team' || sub === 'campaigns' || sub === 'failures' || sub === 'calls' || sub === 'webchat' ? sub : 'overview';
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
              <Input type="date" value={from} max={today} onChange={(e) => { setFrom(e.target.value); setError(null); }} aria-invalid={Boolean(error)} />
            </label>
            <label className="grid gap-1 text-xs font-medium text-muted-foreground">
              {tr('to')}
              <Input type="date" value={to} max={today} onChange={(e) => { setTo(e.target.value); setError(null); }} aria-invalid={Boolean(error)} />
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

export function AnalyticsHeader() {
  const t = useTranslations('Analytics.insights');
  const tr = useTranslations('Analytics.range');
  const tc = useTranslations('Analytics.channel');
  const format = useFormatter();
  const tab = tabOf(usePathname());
  const { range, setRange, channel, setChannel, number, setNumber, numbers, shown } = useAnalyticsFilters();
  const [customOpen, setCustomOpen] = useState(false);
  const periodRef = useRef<HTMLButtonElement>(null);
  const custom = range.preset === 'custom';
  const day = (d: string) => format.dateTime(new Date(`${d}T00:00:00Z`), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const customLabel = custom && range.from && range.to ? (range.from === range.to ? day(range.from) : `${day(range.from)} – ${day(range.to)}`) : tr('custom');
  const today = shown?.range.endDay && ENDS_TODAY.has(shown.range.preset ?? '') ? shown.range.endDay : browserToday();

  // One menu for the longer periods: a calendar period, or custom dates (the popover). Custom dates show as the
  // menu's value; "Custom dates" stays in the list so they can be changed again.
  const periodPick = custom ? 'custom' : CALENDAR.includes(range.preset as (typeof CALENDAR)[number]) ? range.preset : NONE;
  // Calls are WhatsApp only (v2.0-f): no channel menu, the number filter always, WhatsApp in the caption.
  const callsTab = tab === 'calls';
  // Website chat (v1.2-w8): neither the channel menu nor the number filter applies.
  const webchatTab = tab === 'webchat';
  const calendarPick = CALENDAR.includes(range.preset as (typeof CALENDAR)[number]) ? range.preset : NONE;

  return (
    <div className="space-y-3" data-support-area="analytics.header">
      <PageHeader title={t(`tabs.${tab}.title`)} subtitle={t(`tabs.${tab}.description`)} className="mb-0">
        <SegmentedControl
          aria-label={tr('label')}
          value={range.preset}
          onValueChange={(preset) => setRange({ preset })}
          options={QUICK.map((preset) => ({ value: preset, label: tr(preset) }))}
          className="w-full min-[761px]:w-auto"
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
        {!callsTab && !webchatTab && <Select value={channel || NONE} onValueChange={(v) => setChannel(!v || v === NONE ? '' : (v as typeof channel))}>
          <SelectTrigger aria-label={tc('label')} className={filterTrigger}>
            <SelectValue>{(v: string) => (v === NONE ? tc('all') : tc(v as 'whatsapp' | 'instagram'))}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>{tc('all')}</SelectItem>
            <SelectItem value="whatsapp">{tc('whatsapp')}</SelectItem>
            <SelectItem value="instagram">{tc('instagram')}</SelectItem>
          </SelectContent>
        </Select>}
        {!webchatTab && (callsTab || channel !== 'instagram') && <NumberFilter numbers={numbers} value={number} onChange={setNumber} />}
      </PageHeader>
      {shown && (
        <p className="text-[13px] text-muted-foreground" aria-live="polite">
          {t('caption', {
            from: day(shown.range.startDay),
            to: day(shown.range.endDay),
            channel: webchatTab ? tc('webchat') : callsTab ? tc('whatsapp') : channel ? tc(channel) : tc('all'),
          })}
          {shown.previousRange ? ` ${t('comparedWith', { from: day(shown.previousRange.startDay), to: day(shown.previousRange.endDay) })}` : ''}
        </p>
      )}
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
    </div>
  );
}
