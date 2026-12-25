'use client';

/** The form of the chart editor: what the chart counts (group by, split by, calculation, filters, channel) and how it looks. */

import { useEffect, useId, useState, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Check } from 'lucide-react';

import { GroupedList, GroupedListField } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { calcsFor, calcUnit, LINE_KINDS, type Calc, type LineKind } from '@/lib/analytics/explore/calc';
import { DAY_FILTERS, filtersFor, groupsFor, isTimeGroup, MEASURES, SLOT_GROUPS, SOURCES, splitsFor, TIME_GROUPS, type GroupId } from '@/lib/analytics/explore/catalogue';
import { CARD_LIMITS, CELL_STYLES, type DashboardCard } from '@/lib/analytics/explore/dashboard';
import { fitCard } from '@/lib/analytics/explore/dashboard-ops';
import { VIZ_COLORS, type VizKind, type VizUnit } from '@/lib/analytics/viz';
import { moneyInputText, parseMoneyInput } from '@/lib/format/money-input';
import { FilterPicker } from './filter-picker';
import { useExploreWords } from './words';

/** The types that draw a goal. */
const GOAL_KINDS: VizKind[] = ['number', 'gauge', 'line', 'area', 'columns', 'stacked', 'combo'];
/** The types that draw lines over the first figure. */
const LINED_KINDS: VizKind[] = ['line', 'area', 'columns'];
export const MAX_TITLE = 80;

/** One calculation as a word: of the pills, and to tell two apart. */
export const calcKey = (calc: Pick<Calc, 'op' | 'a' | 'b'> | null) => (calc ? `${calc.op} ${calc.a} ${calc.b}` : '');

/** Leaving the page with unsaved changes asks the browser's own question. */
export function useLeaveGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);
}

/** A saved goal as the number a person types: rupees, minutes, per cent. */
export function goalText(target: number | null, unit: VizUnit, currency: string): string {
  if (target === null) return '';
  if (unit === 'money') return moneyInputText(Math.round(target), currency).replace(/[.,]0+$/, '');
  return String(unit === 'duration' ? Math.round((target / 60) * 100) / 100 : target);
}

/** The typed goal as it is saved; null = no goal, undefined = not a usable number. */
export function goalValue(text: string, unit: VizUnit, currency: string): number | null | undefined {
  if (!text.trim()) return null;
  if (unit === 'money') {
    try {
      return parseMoneyInput(text, currency) || undefined;
    } catch {
      return undefined;
    }
  }
  const typed = Number(text);
  if (!Number.isFinite(typed) || typed <= 0) return undefined;
  return unit === 'duration' ? Math.round(typed * 60) : typed;
}

export function EditorFields({ part, draft, currency, onChange }: {
  /** What the chart counts, or how it looks. */
  part: 'data' | 'look';
  draft: DashboardCard;
  /** What money figures are counted in. */
  currency: string;
  onChange: (patch: Partial<DashboardCard>) => void;
}) {
  const t = useTranslations('Analytics.builder.editor');
  const tc = useTranslations('Analytics.channel');
  const tf = useTranslations('Analytics.builder.filters');
  const format = useFormatter();
  const words = useExploreWords();
  const titleId = useId();

  const groups = groupsFor(draft.measures);
  const time = isTimeGroup(draft.group);
  const splits = splitsFor(draft.measures, draft.group);
  // The map shows every state in its own place.
  const ranked = !time && !(SLOT_GROUPS as readonly GroupId[]).includes(draft.group) && draft.kind !== 'map';
  const first = draft.measures[0];
  const has = draft.measures.length > 0;
  const canOutlook = has && !draft.where.some((f) => DAY_FILTERS.includes(f.group)) && fitCard({ ...draft, outlook: true }).outlook;
  const calcs = draft.split ? [] : calcsFor(draft.measures);
  // The first figure drawn: goals and lines belong to it.
  const alone = draft.calc?.only ? draft.calc : null;
  const subject = has ? { key: alone ? calcKey(alone) : first, name: alone ? words.calc(alone) : words.measure(first), unit: (alone && calcUnit(alone)) ?? MEASURES[first].unit } : null;

  if (part === 'data') return (
    <>
      {has && (
        <Section title={t('groupBy')}>
          <Pills label={t('groupBy')} value={time ? 'time' : draft.group} onChange={(group) => onChange({ group })}
            options={groups.filter((g) => g === 'time' || !isTimeGroup(g)).map((g): [GroupId, string] => [g, g === 'time' ? t('overTime') : words.group(g)])} />
          {time && (
            <SegmentedControl aria-label={t('step.label')} value={draft.group} onValueChange={(group) => onChange({ group })}
              options={TIME_GROUPS.map((g) => ({ value: g as GroupId, label: t(`step.${g}`) }))} />
          )}
        </Section>
      )}

      {splits.length > 0 && (
        <Section title={t('splitBy')}>
          <Pills label={t('splitBy')} value={draft.split ?? ''} onChange={(split) => onChange({ split: split || null })}
            options={[['', t('nothing')], ...splits.map((s): [GroupId, string] => [s, words.group(s)])]} />
        </Section>
      )}

      {calcs.length > 0 && (
        <Section title={t('calc.title')}>
          <Pills label={t('calc.title')} value={calcKey(draft.calc)} options={[['', t('nothing')], ...calcs.map((c): [string, string] => [calcKey(c), words.calc(c)])]}
            onChange={(key) => {
              const calc = calcs.find((c) => calcKey(c) === key);
              onChange({ calc: calc ? { ...calc, only: draft.calc?.only ?? false } : null });
            }} />
          {draft.calc && (
            <GroupedList>
              <Toggle label={t('calc.only')} on={draft.calc.only} onChange={(only) => onChange({ calc: draft.calc && { ...draft.calc, only } })} />
            </GroupedList>
          )}
        </Section>
      )}
      {/* Rates and factors cannot be put together with anything. */}
      {draft.measures.length === 1 && !draft.split && !['percent', 'ratio'].includes(MEASURES[first].unit) && (
        <p className="px-1 text-footnote text-muted-foreground">{t('calc.needsTwo')}</p>
      )}

      {has && (
        <Section title={tf('title')}>
          <FilterPicker label={tf('title')} value={draft.where} groups={filtersFor(draft.measures, draft.group).filter((g) => g !== 'channel' || !draft.channel)} measureFor={() => first} onChange={(where) => onChange({ where })} />
        </Section>
      )}

      {has && draft.measures.every((m) => SOURCES[MEASURES[m].source].filtered) && (
        <Section title={tc('label')}>
          <Pills label={tc('label')} value={draft.channel ?? ''} onChange={(channel) => onChange({ channel: channel || null })}
            options={[['', tc('all')], ['whatsapp', tc('whatsapp')], ['instagram', tc('instagram')]]} />
        </Section>
      )}
    </>
  );

  return (
    <>
      <Section title={<label htmlFor={titleId}>{t('title')}</label>}>
        <Input id={titleId} value={draft.title} maxLength={MAX_TITLE} autoComplete="off" placeholder={has ? words.cardTitle({ ...draft, title: '' }) : undefined}
          onChange={(e) => onChange({ title: e.target.value })} />
      </Section>
      <GroupedList>
        <GroupedListField label={t('colour')} stacked>
          <Colours value={draft.color} onChange={(color) => onChange({ color })} />
        </GroupedListField>
        <Toggle label={t('values')} on={draft.values} onChange={(values) => onChange({ values })} />
        <Toggle label={t('legend')} on={draft.legend} onChange={(legend) => onChange({ legend })} />
        {subject && !draft.split && LINED_KINDS.includes(draft.kind) && (
          <GroupedListField label={t('lines.label')} hint={t('goal.hint', { figure: subject.name })} stacked>
            <Lines time={isTimeGroup(draft.group)} value={draft.lines} onChange={(lines) => onChange({ lines })} />
          </GroupedListField>
        )}
        {(draft.kind === 'stacked' || draft.kind === 'stackedBars') && <Toggle label={t('share')} on={draft.share} onChange={(share) => onChange({ share })} />}
        {draft.kind === 'table' && (
          <GroupedListField label={t('cells.label')} stacked>
            <SegmentedControl aria-label={t('cells.label')} value={draft.cells} onValueChange={(cells) => onChange({ cells })}
              options={CELL_STYLES.map((style) => ({ value: style, label: t(`cells.${style}`) }))} />
          </GroupedListField>
        )}
        {ranked && (
          <>
            <GroupedListField label={t('sort.label')} stacked>
              <SegmentedControl aria-label={t('sort.label')} value={draft.sort} onValueChange={(sort) => onChange({ sort })}
                options={[{ value: 'value', label: t('sort.value') }, { value: 'name', label: t('sort.name') }]} />
            </GroupedListField>
            <GroupedListField label={t('limit')} hint={t('limitHint')} stacked>
              <SegmentedControl aria-label={t('limit')} value={String(draft.limit)}
                onValueChange={(v) => onChange({ limit: Number(v) as DashboardCard['limit'] })}
                options={CARD_LIMITS.map((n) => ({ value: String(n), label: format.number(n) }))} />
            </GroupedListField>
          </>
        )}
        {subject && GOAL_KINDS.includes(draft.kind) && (
          <Goal key={`${subject.key}-${currency}`} target={draft.target} unit={subject.unit} figure={subject.name} currency={currency}
            onChange={(target) => onChange({ target })} />
        )}
        <Toggle label={t('compare')} on={draft.compare} onChange={(compare) => onChange({ compare })} />
        {canOutlook && <Toggle label={t('outlook')} hint={t('outlookHint')} on={draft.outlook} onChange={(outlook) => onChange({ outlook })} />}
      </GroupedList>
    </>
  );
}

export function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2.5">
      <h3 className="px-1 text-[13px] font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

const PILL = 'flex min-h-8 items-center rounded-full border border-separator bg-grouped-surface px-3 py-1 text-[13px] transition-colors hover:bg-muted/60 '
  + 'peer-checked:border-primary peer-checked:bg-primary/10 peer-checked:font-medium peer-focus-visible:ring-2 peer-focus-visible:ring-ring/50 pointer-coarse:min-h-11 pointer-coarse:px-4';

/** One choice of several as pills that wrap. Native radios underneath, so the arrow keys work. */
function Pills<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (value: T) => void }) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map(([v, text]) => (
        <label key={v} className="relative max-w-full cursor-pointer">
          <input type="radio" name={name} value={v} checked={v === value} onChange={() => onChange(v)} className="peer sr-only" />
          <span className={PILL}>{text}</span>
        </label>
      ))}
    </div>
  );
}

/** Any number of lines as pills. Native checkboxes underneath; the tick tells them from pills of which only one holds. */
function Lines({ time, value, onChange }: { time: boolean; value: LineKind[]; onChange: (value: LineKind[]) => void }) {
  const t = useTranslations('Analytics.builder.editor.lines');
  return (
    <div role="group" aria-label={t('label')} className="flex flex-wrap gap-1.5">
      {/* A trend needs an order that time gives; products or labels have none. */}
      {LINE_KINDS.filter((kind) => time || kind !== 'trend').map((kind) => {
        const on = value.includes(kind);
        return (
          <label key={kind} className="relative max-w-full cursor-pointer">
            <input type="checkbox" checked={on} onChange={() => onChange(LINE_KINDS.filter((k) => (k === kind ? !on : value.includes(k))))} className="peer sr-only" />
            <span className={PILL}>{on && <Check aria-hidden className="me-1 size-3.5 shrink-0" />}{t(kind)}</span>
          </label>
        );
      })}
    </div>
  );
}

/** The app's own colour by name (it follows the theme), then the eight of the charts. */
function Colours({ value, onChange }: { value: number | null; onChange: (value: number | null) => void }) {
  const t = useTranslations('Analytics.builder.editor');
  const name = useId();
  return (
    <div role="radiogroup" aria-label={t('colour')} className="flex flex-wrap items-center gap-x-0.5 gap-y-1">
      <label className="relative me-1.5 cursor-pointer">
        <input type="radio" name={name} checked={value === null} onChange={() => onChange(null)} className="peer sr-only" />
        <span className={PILL}>{t('colours.app')}</span>
      </label>
      {VIZ_COLORS.map((color, i) => {
        const n = i + 1;
        const text = t(`colours.c${n}`);
        return (
          <label key={n} title={text} className="relative grid size-9 cursor-pointer place-items-center pointer-coarse:size-11">
            <input type="radio" name={name} aria-label={text} checked={value === n} onChange={() => onChange(n)} className="peer sr-only" />
            <span aria-hidden style={{ background: color }}
              className="grid size-7 place-items-center rounded-full text-white ring-offset-2 ring-offset-grouped-surface peer-focus-visible:ring-2 peer-focus-visible:ring-ring/50">
              {value === n && <Check className="size-4" />}
            </span>
          </label>
        );
      })}
    </div>
  );
}

function Toggle({ label, hint, on, onChange }: { label: string; hint?: string; on: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <GroupedListField label={label} hint={hint} labelId={id}>
      <Switch checked={on} onCheckedChange={onChange} aria-labelledby={id} />
    </GroupedListField>
  );
}

/** Keeps what is typed; the parent gives it a new key when the figure changes. */
function Goal({ target, unit, figure, currency, onChange }: {
  target: number | null; unit: VizUnit; figure: string; currency: string; onChange: (target: number | null) => void;
}) {
  const t = useTranslations('Analytics.builder.editor.goal');
  const id = useId();
  const [text, setText] = useState(() => goalText(target, unit, currency));
  const bad = goalValue(text, unit, currency) === undefined;
  const after = unit === 'money' ? currency : unit === 'duration' ? t('minutes') : unit === 'percent' ? '%' : unit === 'ratio' ? '×' : null;
  return (
    <GroupedListField label={t('label')} hint={t('hint', { figure })} htmlFor={id} stacked error={bad ? t('bad') : undefined}>
      <span className="flex min-w-0 items-center gap-2">
        <Input id={id} type={unit === 'money' ? 'text' : 'number'} inputMode="decimal" min={0} step="any" placeholder={t('none')} value={text} aria-invalid={bad || undefined}
          aria-describedby={after ? `${id}-unit` : undefined} className="w-40 tabular-nums"
          // Scrolling the form must not change the number.
          onWheel={(e) => e.currentTarget.blur()}
          onChange={(e) => { setText(e.target.value); onChange(goalValue(e.target.value, unit, currency) ?? null); }} />
        {after && <span id={`${id}-unit`} className="shrink-0 text-sm text-muted-foreground">{after}</span>}
      </span>
    </GroupedListField>
  );
}
