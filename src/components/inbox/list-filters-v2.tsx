'use client';

import { useEffect, useState } from 'react';
import { CalendarRange, ListPlus, Megaphone, Reply } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { addDays, format } from 'date-fns';
import type { FilterCategory } from '@/components/inbox/inbox-filter-picker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { createClient } from '@/lib/data/client';
import {
  MAX_LIST_TEXT,
  parseListDate,
  parseListDateRange,
  type InboxListQuery,
  type ListCustomField,
  type ListCustomFieldOp,
} from '@/lib/inbox/inbox-filters';
import { dayInZone } from '@/lib/time/workspace-time';

/** The v3.0-b part of the list query: all null means none of these filters is on. */
export type ListFiltersV2 = Pick<InboxListQuery, 'lastFrom' | 'lastTo' | 'campaign' | 'customField' | 'lastReplyBy'>;
export const NO_FILTERS_V2: ListFiltersV2 = { lastFrom: null, lastTo: null, campaign: null, customField: null, lastReplyBy: null };

type Named = { id: string; name: string };
/** What the campaign and custom field filters offer. */
export interface ListFilterChoices { campaigns: Named[]; fields: Named[] }
const NO_CHOICES: ListFilterChoices = { campaigns: [], fields: [] };

/** The 100 newest campaigns and the workspace's custom fields, read once the feature is on; a failed read offers none. */
export function useListFilterChoices(on: boolean): ListFilterChoices {
  const [choices, setChoices] = useState(NO_CHOICES);
  useEffect(() => {
    if (!on) return;
    let cancelled = false;
    const db = createClient();
    void (async () => {
      const [campaigns, fields] = await Promise.all([
        // An SMS campaign is in no chat, so the filter would always find nothing.
        Promise.resolve(db.from('broadcasts').select('id,name').neq('channel', 'sms').order('created_at', { ascending: false }).limit(100)).catch(() => null),
        Promise.resolve(db.from('custom_fields').select('id,field_name').order('field_name')).catch(() => null),
      ]);
      if (cancelled) return;
      setChoices({
        campaigns: (campaigns?.data ?? []) as Named[],
        fields: ((fields?.data ?? []) as { id: string; field_name: string }[]).map((f) => ({ id: f.id, name: f.field_name })),
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [on]);
  return choices;
}

const shortDay = (day: string) => (parseListDate(day) ? format(new Date(`${day}T00:00:00`), 'd MMM') : '');
/** "1 Mar – 7 Mar"; an open end is left out. */
export function dateRangeLabel(from: string | null, to: string | null): string {
  if (from && to && from === to) return shortDay(from);
  return `${from ? shortDay(from) : ''} – ${to ? shortDay(to) : ''}`.trim();
}

/** The oldest day the inputs take; a year still being typed ('0202-03-01') is before it. */
const FIRST_DAY = '2000-01-01';
/** Keeps the browser's year to four digits. */
const LAST_DAY = '9999-12-31';
const typedDayOk = (day: string) => day === '' || (parseListDate(day) !== null && day >= FIRST_DAY);
/** The range two date inputs hold, the right way round; null while a date is still being typed. */
export function typedDateRange(from: string, to: string): Pick<ListFiltersV2, 'lastFrom' | 'lastTo'> | null {
  return typedDayOk(from) && typedDayOk(to) ? parseListDateRange(from, to) : null;
}

const LABEL = 'text-muted-foreground block space-y-1 text-xs';

function LastMessagePanel({ value, onChange }: { value: ListFiltersV2; onChange: (next: Partial<ListFiltersV2>) => void }) {
  const t = useTranslations('Inbox.conversationList');
  const { timeZone } = useWorkspaceTime();
  // What the inputs show: the text as typed. Only a finished date reaches the list, since each change is a query.
  const [draft, setDraft] = useState({ from: value.lastFrom ?? '', to: value.lastTo ?? '', applied: value });
  if (draft.applied.lastFrom !== value.lastFrom || draft.applied.lastTo !== value.lastTo)
    setDraft({ from: value.lastFrom ?? '', to: value.lastTo ?? '', applied: value }); // changed elsewhere: a chip or a saved view
  const apply = (range: Pick<ListFiltersV2, 'lastFrom' | 'lastTo'>) => {
    setDraft({ from: range.lastFrom ?? '', to: range.lastTo ?? '', applied: { ...value, ...range } });
    onChange(range);
  };
  const type = (from: string, to: string) => {
    const range = typedDateRange(from, to);
    setDraft({ from, to, applied: range ? { ...value, ...range } : value });
    if (range && (range.lastFrom !== value.lastFrom || range.lastTo !== value.lastTo)) onChange(range);
  };
  // The presets only fill the two dates: a saved view keeps those dates.
  const preset = (days: number) => {
    const today = dayInZone(new Date(), timeZone);
    apply({ lastFrom: format(addDays(new Date(`${today}T00:00:00`), 1 - days), 'yyyy-MM-dd'), lastTo: today });
  };
  return (
    <div className="space-y-3" data-filter-panel="lastMessage">
      <label className={LABEL}>
        <span>{t('lastMessageFrom')}</span>
        <Input type="date" value={draft.from} min={FIRST_DAY} max={value.lastTo ?? LAST_DAY} aria-invalid={!typedDayOk(draft.from)} onChange={(e) => type(e.target.value, draft.to)} />
      </label>
      <label className={LABEL}>
        <span>{t('lastMessageTo')}</span>
        <Input type="date" value={draft.to} min={value.lastFrom ?? FIRST_DAY} max={LAST_DAY} aria-invalid={!typedDayOk(draft.to)} onChange={(e) => type(draft.from, e.target.value)} />
      </label>
      <div className="flex flex-wrap gap-1.5">
        {([[1, 'presetToday'], [7, 'preset7Days'], [30, 'preset30Days']] as const).map(([days, key]) => (
          <Button key={key} type="button" variant="outline" size="sm" onClick={() => preset(days)}>{t(key)}</Button>
        ))}
        {(value.lastFrom || value.lastTo) && (
          <Button type="button" variant="ghost" size="sm" onClick={() => apply({ lastFrom: null, lastTo: null })}>{t('clearAll')}</Button>
        )}
      </div>
    </div>
  );
}

function CustomFieldPanel({ value, fields, onChange }: {
  value: ListCustomField | null;
  fields: Named[];
  onChange: (next: Partial<ListFiltersV2>) => void;
}) {
  const t = useTranslations('Inbox.conversationList');
  const [id, setId] = useState(value?.id ?? '');
  const [op, setOp] = useState<ListCustomFieldOp>(value?.op ?? 'is');
  const [text, setText] = useState(value?.value ?? '');
  const ready = id !== '' && (op === 'set' || text.trim() !== '');
  return (
    <form
      className="space-y-3"
      data-filter-panel="customField"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) onChange({ customField: { id, op, value: op === 'set' ? '' : text.trim() } });
      }}
    >
      <Select value={id} onValueChange={(next) => setId(next ?? '')}>
        <SelectTrigger className="w-full" aria-label={t('customField')}>
          <SelectValue placeholder={t('customField')} />
        </SelectTrigger>
        <SelectContent>
          {fields.map((f) => <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>)}
        </SelectContent>
      </Select>
      <Select value={op} onValueChange={(next) => setOp((next ?? 'is') as ListCustomFieldOp)}>
        <SelectTrigger className="w-full" aria-label={t('customFieldValue')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="is">{t('customFieldIs')}</SelectItem>
          <SelectItem value="contains">{t('customFieldContains')}</SelectItem>
          <SelectItem value="set">{t('customFieldSet')}</SelectItem>
        </SelectContent>
      </Select>
      {op !== 'set' && (
        <Input value={text} maxLength={MAX_LIST_TEXT} placeholder={t('customFieldValue')} aria-label={t('customFieldValue')} onChange={(e) => setText(e.target.value)} />
      )}
      <div className="flex gap-1.5">
        <Button type="submit" size="sm" disabled={!ready}>{t('applyFilter')}</Button>
        {value && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange({ customField: null })}>{t('clearAll')}</Button>
        )}
      </div>
    </form>
  );
}

/** The picker's four extra categories; none while the server has them switched off. */
export function listFilterCategories({ on, value, choices, t, onChange }: {
  on: boolean;
  value: ListFiltersV2;
  choices: ListFilterChoices;
  t: ReturnType<typeof useTranslations<'Inbox.conversationList'>>;
  onChange: (next: Partial<ListFiltersV2>) => void;
}): FilterCategory[] {
  if (!on) return [];
  return [
    {
      id: 'lastMessage',
      label: t('lastMessage'),
      icon: <CalendarRange />,
      options: [],
      activeCount: value.lastFrom || value.lastTo ? 1 : 0,
      panel: <LastMessagePanel value={value} onChange={onChange} />,
    },
    {
      id: 'lastReplyBy',
      label: t('lastReplyBy'),
      icon: <Reply />,
      options: ([null, 'customer', 'team'] as const).map((by) => ({
        id: by ?? 'any',
        label: t(by === 'customer' ? 'lastReplyCustomer' : by === 'team' ? 'lastReplyTeam' : 'lastReplyAny'),
        reset: by === null,
        selected: value.lastReplyBy === by,
        onSelect: () => onChange({ lastReplyBy: by }),
      })),
    },
    {
      id: 'campaign',
      label: t('campaign'),
      icon: <Megaphone />,
      options: [
        { id: '', label: t('anyCampaignReset'), reset: true, selected: value.campaign === null, onSelect: () => onChange({ campaign: null }) },
        { id: 'any', label: t('anyCampaign'), selected: value.campaign === 'any', onSelect: () => onChange({ campaign: 'any' }) },
        ...choices.campaigns.map((c) => ({
          id: c.id,
          label: c.name,
          selected: value.campaign === c.id,
          onSelect: () => onChange({ campaign: c.id }),
        })),
      ],
    },
    ...(choices.fields.length > 0
      ? [
          {
            id: 'customField',
            label: t('customField'),
            icon: <ListPlus />,
            options: [],
            activeCount: value.customField ? 1 : 0,
            // Keyed by the applied filter, so clearing it or opening a saved view refills the form.
            panel: (
              <CustomFieldPanel
                key={value.customField ? `${value.customField.id}|${value.customField.op}|${value.customField.value}` : ''}
                value={value.customField}
                fields={choices.fields}
                onChange={onChange}
              />
            ),
          },
        ]
      : []),
  ];
}

/** One removable chip per filter in use (the date range is one). */
export function listFilterChips({ value, choices, t }: {
  value: ListFiltersV2;
  choices: ListFilterChoices;
  t: ReturnType<typeof useTranslations<'Inbox.conversationList'>>;
}) {
  const field = value.customField;
  const fieldName = field ? choices.fields.find((f) => f.id === field.id)?.name ?? t('customField') : '';
  return [
    ...(value.lastFrom || value.lastTo
      ? [{ id: 'lastMessage', icon: CalendarRange, label: dateRangeLabel(value.lastFrom, value.lastTo), clear: { lastFrom: null, lastTo: null } as Partial<ListFiltersV2> }]
      : []),
    ...(value.lastReplyBy
      ? [{ id: 'lastReplyBy', icon: Reply, label: t(value.lastReplyBy === 'customer' ? 'lastReplyCustomer' : 'lastReplyTeam'), clear: { lastReplyBy: null } as Partial<ListFiltersV2> }]
      : []),
    ...(value.campaign
      ? [{
          id: 'campaign',
          icon: Megaphone,
          label: value.campaign === 'any' ? t('anyCampaign') : choices.campaigns.find((c) => c.id === value.campaign)?.name ?? t('campaign'),
          clear: { campaign: null } as Partial<ListFiltersV2>,
        }]
      : []),
    ...(field
      ? [{ id: 'customField', icon: ListPlus, label: field.op === 'set' ? fieldName : `${fieldName}: ${field.value}`, clear: { customField: null } as Partial<ListFiltersV2> }]
      : []),
  ];
}
