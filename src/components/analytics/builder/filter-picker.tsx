'use client';

/** Filters as chips ("Channel: WhatsApp") with one popover to add and change them. Used for one chart and for the whole page. */

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Plus, X } from 'lucide-react';

import { Loadable } from '@/components/analytics/insights/parts';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { isTimeGroup, MAX_FILTER_KEYS, MAX_FILTERS, MAX_ROWS, type GroupId, type MeasureId } from '@/lib/analytics/explore/catalogue';
import type { CardFilter } from '@/lib/analytics/explore/dashboard';
import { cn } from '@/lib/utils';
import { FIXED_VALUES } from './to-viz';
import { useExplore } from './use-explore';
import { useExploreWords } from './words';

type Value = CardFilter['values'][number];

/** Slots of time are the same in every period, so they are never asked for. */
const SLOTS: Partial<Record<GroupId, readonly string[]>> = {
  hour: Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0')),
  weekday: ['1', '2', '3', '4', '5', '6', '7'],
};
/** A list longer than this gets a search. */
const SHORT = 8;

/** What can be ticked: the values that came back, the fixed words that did not, and the ones chosen before. */
export function optionsOf(group: GroupId, rows: readonly { key: string; name?: string }[], chosen: readonly Value[]): { key: string; name?: string }[] {
  const all = new Map<string, { key: string; name?: string }>();
  const words = (SLOTS[group] ?? FIXED_VALUES[group] ?? [])
    // Messenger (v2.3-f) is offered only when it has figures.
    .filter((key) => !(group === 'channel' && key === 'messenger')).map((key) => ({ key }));
  for (const row of [...rows, ...words, ...chosen]) {
    // Every chat has a channel, so the server knows no "none" there.
    if (!all.has(row.key) && !(group === 'channel' && row.key === 'none')) all.set(row.key, row);
  }
  return [...all.values()];
}

/** The filters with the values of one grouping changed. It keeps its place; a new one goes to `at`; without values it is gone. */
export function withValues(filters: readonly CardFilter[], group: GroupId, at: number, values: Value[]): CardFilter[] {
  const old = filters.find((f) => f.group === group);
  const rest = filters.filter((f) => f.group !== group);
  return values.length ? [...rest.slice(0, at), { ...old, group, values }, ...rest.slice(at)] : rest;
}

const ROW = 'flex min-h-9 w-full items-center gap-3 rounded-lg px-2 py-1.5 text-start text-sm pointer-coarse:min-h-11';
const RING = 'outline-none focus-visible:ring-2 focus-visible:ring-ring/50';

export function FilterPicker({ value, groups, measureFor, onChange, label }: {
  value: CardFilter[];
  groups: GroupId[];
  /** The figure whose rows name the values of a grouping. */
  measureFor: (group: GroupId) => MeasureId;
  onChange: (next: CardFilter[]) => void;
  label: string;
}) {
  const t = useTranslations('Analytics.builder.filters');
  const words = useExploreWords();
  const id = useId();
  const addId = `${id}-add`;
  const [open, setOpen] = useState(false);
  // The grouping the popover shows and the place of its chip; null = the list of groupings. It stays until the popover has faded out.
  const [at, setAt] = useState<{ group: GroupId; index: number } | null>(null);

  // Days are picked by clicking a chart; their chips can only be removed here.
  const offered: GroupId[] = groups.filter((g) => !isTimeGroup(g));
  const left = offered.filter((g) => !value.some((f) => f.group === g));
  // The popover hangs on its chip, which therefore stays while nothing is ticked.
  const empty = at && !value.some((f) => f.group === at.group) ? at : null;
  const chips = empty ? [...value.slice(0, empty.index), { group: empty.group, values: [] }, ...value.slice(empty.index)] : value;

  const textOf = ({ group, values }: CardFilter) => {
    if (!values.length) return words.group(group);
    return t('chip', { group: words.group(group), value: values.length > 1 ? t('chosen', { count: values.length }) : words.value(group, values[0], null).long });
  };
  const remove = (group: GroupId) => {
    // A chip with nothing ticked was never saved.
    if (value.some((f) => f.group === group)) onChange(value.filter((f) => f.group !== group));
    setOpen(false);
    setAt(null);
    // The pressed button goes away with its chip.
    document.getElementById(addId)?.focus();
  };

  return (
    <Popover open={open} triggerId={at ? `${id}-${at.group}` : addId}
      onOpenChange={(next, { trigger }) => {
        setOpen(next);
        if (!next) return;
        const group = chips.find((f) => trigger?.id === `${id}-${f.group}`)?.group;
        // Counted among the filters, not the chips: the empty chip goes away.
        const index = value.findIndex((f) => f.group === group);
        setAt(!group ? null : index < 0 ? at : { group, index });
      }}
      onOpenChangeComplete={(now) => { if (!now) setAt(null); }}>
      <div role="group" aria-label={label} className="flex min-w-0 flex-wrap items-center gap-1.5">
        {chips.map((filter) => {
          const text = textOf(filter);
          return (
            <span key={filter.group} className="flex min-h-8 max-w-[min(100%,20rem)] min-w-0 items-center rounded-full border border-separator bg-grouped-surface text-[13px]">
              {offered.includes(filter.group) ? (
                <PopoverTrigger id={`${id}-${filter.group}`} title={text}
                  className={cn(RING, 'min-h-7.5 min-w-0 cursor-pointer truncate rounded-full ps-3 pe-1.5 transition-colors hover:bg-muted/60 aria-expanded:bg-muted pointer-coarse:min-h-11')}>
                  {text}
                </PopoverTrigger>
              ) : <span title={text} className="min-w-0 truncate ps-3 pe-1.5">{text}</span>}
              <Button type="button" variant="ghost" size="icon-sm" className="rounded-full" aria-label={t('remove', { filter: text })} onClick={() => remove(filter.group)}><X /></Button>
            </span>
          );
        })}
        <PopoverTrigger id={addId} render={<Button type="button" variant="outline" />}><Plus />{t('add')}</PopoverTrigger>
      </div>
      <PopoverContent align="start" className="max-h-(--available-height) max-w-[calc(100vw-1.5rem)]"
        // A chip without values is about to go, so the focus goes to the button that stays.
        finalFocus={empty ? () => document.getElementById(addId) : undefined}>
        {at ? (
          <ValueList key={at.group} group={at.group} measure={measureFor(at.group)} chosen={value.find((f) => f.group === at.group)?.values ?? []}
            onChange={(values) => onChange(withValues(value, at.group, at.index, values))} onDone={() => setOpen(false)} />
        ) : (
          <>
            <PopoverTitle className="px-2 text-[13px] text-muted-foreground">{t('by')}</PopoverTitle>
            {value.length >= MAX_FILTERS ? <Say text={t('full', { count: MAX_FILTERS })} /> : !left.length ? <Say text={t('noneLeft')} /> : (
              <div className="slim-scroll max-h-72 min-h-0 overflow-y-auto overscroll-contain">
                {left.map((group) => (
                  <button key={group} type="button" className={cn(ROW, RING, 'cursor-pointer hover:bg-muted focus-visible:ring-inset')} onClick={() => setAt({ group, index: value.length })}>
                    {words.group(group)}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

const Say = ({ text, hint }: { text: string; hint?: string }) => (
  <div role="status" className="space-y-1 px-2 py-2 text-sm text-muted-foreground">
    <p>{text}</p>
    {hint && <p>{hint}</p>}
  </div>
);

/** Every value of a grouping in the period shown. Mounted only while the popover shows it, so nothing is asked before. */
function useValues(group: GroupId, measure: MeasureId, chosen: readonly Value[]) {
  const asks = !SLOTS[group];
  const { answers, error, retry } = useExplore(asks ? [{ id: 'values', measures: [measure], group, split: null, channel: null, where: [], outlook: false }] : [], { enabled: asks });
  const answer = asks ? answers.values : undefined;
  const failed = asks && (error || answer?.status === 'error');
  return {
    options: optionsOf(group, answer?.status === 'ok' ? answer.rows : [], chosen),
    status: answer?.status ?? 'ok', more: !!answer?.more, loading: asks && !answer && !failed, failed, retry,
  };
}

/** The values of one grouping as a list to tick. Each tick counts at once. */
export function ValueList({ group, measure, chosen, onChange, onDone }: {
  group: GroupId; measure: MeasureId; chosen: Value[]; onChange: (values: Value[]) => void; onDone: () => void;
}) {
  const t = useTranslations('Analytics.builder.filters');
  const tc = useTranslations('Analytics.builder.card');
  const words = useExploreWords();
  const box = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  // A value that was chosen stays in the list after it is unticked.
  const [before] = useState(chosen);
  const { options, status, more, loading, failed, retry } = useValues(group, measure, before);
  const named = options.map((row) => ({ key: row.key, name: words.value(group, row, null).long }));
  const shown = named.filter((o) => o.name.toLowerCase().includes(text.trim().toLowerCase()));
  const full = chosen.length >= MAX_FILTER_KEYS;

  // The list of groupings, and the button that had the focus, have just gone.
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, []);

  return (
    <div ref={box} tabIndex={-1} role="group" aria-label={words.group(group)} className="flex min-h-0 flex-col gap-2 outline-none">
      <PopoverTitle className="px-2 text-[13px] text-muted-foreground">{words.group(group)}</PopoverTitle>
      <Loadable loading={loading} error={failed} onRetry={retry} height="h-32">
        {status !== 'ok' ? <Say text={tc(status === 'role' ? 'role' : status === 'locked' ? 'locked' : 'off')} hint={status === 'role' ? tc('roleHint') : undefined} /> : !named.length ? <Say text={t('empty')} /> : (
          <>
            {named.length > SHORT && <Input type="text" autoComplete="off" aria-label={t('search')} placeholder={t('search')} value={text} onChange={(e) => setText(e.target.value)} className="shrink-0" />}
            {full && <Say text={t('valuesFull', { count: MAX_FILTER_KEYS })} />}
            {!shown.length ? <Say text={t('noMatch')} /> : (
              <div className="slim-scroll max-h-64 min-h-0 overflow-y-auto overscroll-contain">
                {shown.map((option) => {
                  const on = chosen.some((v) => v.key === option.key);
                  const off = full && !on;
                  return (
                    <label key={option.key} className={cn(ROW, off ? 'text-muted-foreground' : 'cursor-pointer hover:bg-muted/60')}>
                      <Checkbox checked={on} disabled={off} onCheckedChange={() => onChange(on ? chosen.filter((v) => v.key !== option.key) : [...chosen, option])} />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{option.name}</span>
                    </label>
                  );
                })}
              </div>
            )}
            {more && <p className="px-2 text-xs text-muted-foreground">{tc('more', { count: MAX_ROWS })}</p>}
          </>
        )}
      </Loadable>
      <div className="flex shrink-0 justify-between gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={!chosen.length} onClick={() => { onChange([]); box.current?.focus(); }}>{t('clear')}</Button>
        <Button type="button" size="sm" onClick={onDone}>{t('done')}</Button>
      </div>
    </div>
  );
}
