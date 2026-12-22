import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import { MEASURE_IDS, type MeasureId } from '@/lib/analytics/explore/catalogue';
import type { DashboardCard } from '@/lib/analytics/explore/dashboard';
import { newCard, shapeOf } from '@/lib/analytics/explore/dashboard-ops';
import { applyChange, KindRow, sameCard } from './card-editor';
import { EditorFields, goalText, goalValue } from './editor-fields';
import { clash, findMeasures, MeasurePicker } from './measure-picker';

let role = 'owner';
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: role, defaultCurrency: 'INR' }) }));
beforeEach(() => { role = 'owner'; });

const t = en.Analytics.builder.editor;
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>,
);
const fields = (patch: Partial<DashboardCard>) => render(
  (['data', 'look'] as const).map((part) => <EditorFields key={part} part={part} draft={newCard('c', patch)} currency="INR" onChange={() => {}} />),
);
const picker = (chosen: MeasureId[], startOpen = true) =>
  render(<MeasurePicker chosen={chosen} colorOf={() => 'var(--viz-1)'} startOpen={startOpen} searchRef={{ current: null }} onChange={() => {}} />);
const count = (html: string, part: string) => html.split(part).length - 1;

describe('goal', () => {
  it('is typed in the unit people use and kept in the unit figures are counted in', () => {
    expect(goalValue('1500.50', 'money', 'INR')).toBe(150050);
    expect(goalValue('1500', 'money', 'JPY')).toBe(1500);
    expect(goalValue('2.5', 'duration', 'INR')).toBe(150);
    expect(goalValue('40', 'percent', 'INR')).toBe(40);
    expect(goalText(150050, 'money', 'INR')).toBe('1500.50');
    expect(goalText(150000, 'money', 'INR')).toBe('1500');
    expect(goalText(150, 'duration', 'INR')).toBe('2.5');
    expect(goalText(null, 'count', 'INR')).toBe('');
  });

  it('is nothing when empty, and refused when it is not a usable number', () => {
    expect(goalValue(' ', 'count', 'INR')).toBeNull();
    for (const text of ['0', '-5', 'abc']) expect(goalValue(text, 'count', 'INR')).toBeUndefined();
    expect(goalValue('1.234', 'money', 'INR')).toBeUndefined();
  });
});

describe('one change of the form', () => {
  it('drops the goal of another figure, but keeps it when a figure is added', () => {
    const card = newCard('c', { measures: ['sales.revenue'], target: 5000 });
    expect(applyChange(card, { measures: ['chats.firstReply'] }).target).toBeNull();
    expect(applyChange(card, { measures: ['sales.revenue', 'ads.spend'] }).target).toBe(5000);
  });

  it('drops the channel when a figure does not know channels', () => {
    const card = newCard('c', { channel: 'whatsapp' });
    expect(applyChange(card, { measures: ['chats.resolved'] }).channel).toBe('whatsapp');
    expect(applyChange(card, { measures: ['chats.new', 'sales.orders'] }).channel).toBeNull();
  });

  it('takes out a grouping, a split and a type that no longer fit', () => {
    const card = newCard('c', { kind: 'donut', group: 'label' });
    const both = applyChange(card, { measures: ['chats.new', 'sales.orders'] });
    expect(both.group).toBe('time');
    expect(both.kind).not.toBe('donut');
    const split = newCard('c', { split: 'channel' });
    expect(applyChange(split, { measures: ['chats.new', 'chats.resolved'] }).split).toBeNull();
  });

  it('lets the last figure go while another is looked for', () => {
    expect(applyChange(newCard('c'), { measures: [] }).measures).toEqual([]);
  });

  it('knows a changed card from an untouched one', () => {
    const card = newCard('c');
    expect(sameCard(card, { ...card, measures: [...card.measures] })).toBe(true);
    expect(sameCard(card, { ...card, title: 'x' })).toBe(false);
  });
});

describe('figures', () => {
  it('finds a figure by its name or its source and keeps the sources apart', () => {
    const name = (id: MeasureId) => id.split('.')[1];
    const all = findMeasures('', name, (s) => s);
    expect(all.flatMap((g) => g.ids).sort()).toEqual([...MEASURE_IDS].sort());
    expect(findMeasures(' REVENUE ', name, (s) => s)).toEqual([{ source: 'sales', ids: ['sales.revenue'] }, { source: 'ads', ids: ['ads.revenue'] }]);
    expect(findMeasures('webchat', name, (s) => s).map((g) => g.source)).toEqual(['webchat']);
    expect(findMeasures('zzz', name, (s) => s)).toEqual([]);
  });

  it('holds three figures, and a chosen one can always be taken out', () => {
    const three: MeasureId[] = ['chats.new', 'chats.resolved', 'sales.orders'];
    expect(clash('ads.spend', three)).toBe('full');
    expect(clash('chats.new', three)).toBeNull();
    expect(clash('ads.spend', ['chats.new'])).toBeNull();
    const html = picker(three);
    expect(html).toContain('A chart holds 3 figures.');
    expect(count(html, 'aria-disabled="true"')).toBe(MEASURE_IDS.length - 3);
    expect(count(html, 'aria-selected="true"')).toBe(3);
  });

  it('greys the figures a role may not see and says so', () => {
    expect(picker(['chats.new'])).not.toContain('your role cannot see these');
    role = 'viewer';
    const html = picker(['chats.new']);
    expect(html).toContain('your role cannot see these');
    expect(count(html, 'aria-disabled="true"')).toBe(MEASURE_IDS.filter((m) => /^(sales|ads|ai)\./.test(m)).length);
  });

  it('shows the list when asked for, or when nothing is chosen', () => {
    expect(picker(['chats.new'], false)).not.toContain('role="listbox"');
    expect(picker([], false)).toContain('role="listbox"');
  });
});

describe('form', () => {
  it('offers time steps over time, and order and number of rows for other groupings', () => {
    const time = fields({});
    expect(time).toContain(`aria-label="${t.step.label}"`);
    expect(time).not.toContain(`aria-label="${t.sort.label}"`);
    const label = fields({ kind: 'bars', group: 'label' });
    expect(label).not.toContain(`aria-label="${t.step.label}"`);
    expect(label).toContain(`aria-label="${t.sort.label}"`);
    expect(label).toContain(`aria-label="${t.limit}"`);
    // Weekdays keep their own order and are always complete.
    expect(fields({ kind: 'bars', group: 'weekday' })).not.toContain(`aria-label="${t.sort.label}"`);
  });

  it('shows the split, the outlook and the channel only where they work', () => {
    const chats = fields({});
    expect(chats).toContain(`aria-label="${t.splitBy}"`);
    expect(chats).toContain(t.outlook);
    expect(chats).toContain(`aria-label="${en.Analytics.channel.label}"`);
    const ads = fields({ measures: ['ads.return'] });
    expect(ads).not.toContain(`aria-label="${t.splitBy}"`);
    expect(ads).not.toContain(t.outlook);
    expect(ads).not.toContain(`aria-label="${en.Analytics.channel.label}"`);
  });

  it('shows the goal in the unit of the figure, on the types that draw one', () => {
    const money = fields({ measures: ['sales.revenue'], target: 500000 });
    expect(money).toContain('value="5000"');
    expect(money).toContain('>INR<');
    expect(fields({ measures: ['chats.firstReply'], target: 300 })).toContain('value="5"');
    expect(fields({ kind: 'bars', group: 'label' })).not.toContain(`>${t.goal.label}<`);
  });

  it('names every colour', () => {
    const html = fields({ color: 3 });
    for (const name of Object.values(t.colours).slice(1)) expect(html).toContain(`aria-label="${name}"`);
  });
});

describe('chart types', () => {
  it('keeps the ones that do not fit reachable, with one tab stop on the chosen one', () => {
    const html = render(<KindRow kind="line" shape={shapeOf(newCard('c'))} onPick={() => {}} />);
    expect(count(html, 'role="radio"')).toBe(15);
    expect(count(html, 'aria-checked="true"')).toBe(1);
    expect(count(html, 'tabindex="0"')).toBe(1);
    expect(count(html, 'aria-disabled="true"')).toBeGreaterThan(0);
    expect(html).not.toContain(' disabled=""');
  });
});
