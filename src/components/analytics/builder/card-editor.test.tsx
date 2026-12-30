import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import { MEASURE_IDS, type MeasureId } from '@/lib/analytics/explore/catalogue';
import type { DashboardCard } from '@/lib/analytics/explore/dashboard';
import { newCard, shapeOf } from '@/lib/analytics/explore/dashboard-ops';
import { misfit, VIZ_KINDS, type VizKind } from '@/lib/analytics/viz';
import { applyChange, asKind, KindRow, sameCard } from './card-editor';
import { EditorFields, goalText, goalValue } from './editor-fields';
import { clash, findMeasures, MeasurePicker } from './measure-picker';
import { withWords } from './note-editor';

let role = 'owner';
let access: object | null = null;
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: role, access, defaultCurrency: 'INR' }) }));
beforeEach(() => { role = 'owner'; access = null; });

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

  it('drops the goal when the calculation takes the place of the first figure, and when it leaves again', () => {
    const calc = { op: 'divide', a: 'ads.spend', b: 'sales.orders', only: false } as const;
    const card = newCard('c', { measures: ['ads.spend', 'sales.orders'], kind: 'number', target: 5000 });
    const beside = applyChange(card, { calc });
    expect(beside.target).toBe(5000);
    expect(applyChange(beside, { calc: { ...calc, only: true } }).target).toBeNull();
    const alone = newCard('c', { ...card, calc: { ...calc, only: true } });
    expect(applyChange(alone, { title: 'x' }).target).toBe(5000);
    expect(applyChange(alone, { calc: null }).target).toBeNull();
    // Taking out one of its figures takes the calculation with it.
    expect(applyChange(alone, { measures: ['ads.spend'] })).toMatchObject({ calc: null, target: null });
  });

  it('drops the filters its figures do not know, and keeps the others', () => {
    const label = { group: 'label' as const, values: [{ key: 'a', name: 'A' }] };
    const weekday = { group: 'weekday' as const, values: [{ key: '1', name: 'Monday' }] };
    const card = newCard('c', { where: [label, weekday] });
    expect(applyChange(card, { group: 'channel' }).where).toEqual([label, weekday]);
    expect(applyChange(card, { measures: ['chats.new', 'sales.orders'] }).where).toEqual([weekday]);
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

  it('offers the figures of deals to a custom role with the area Deals', () => {
    const off = () => count(picker(['chats.new']), 'aria-disabled="true"');
    role = 'admin';
    const all = off();
    access = { name: 'Reports', role: 'agent', levels: { reports: 'admin', deals: 'viewer' } };
    expect(off()).toBe(all);
    access = { name: 'Reports', role: 'agent', levels: { reports: 'admin', deals: null } };
    expect(off()).toBe(all + MEASURE_IDS.filter((m) => m.startsWith('deals.')).length);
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

  it('offers the calculations two figures allow, and says that a second figure is needed for one', () => {
    const one = fields({ measures: ['ads.spend'] });
    expect(one).toContain(t.calc.needsTwo);
    expect(one).not.toContain(`aria-label="${t.calc.title}"`);
    expect(fields({ measures: ['ads.return'] })).not.toContain(t.calc.needsTwo);
    const two = fields({ measures: ['ads.spend', 'sales.orders'] });
    expect(two).toContain(`aria-label="${t.calc.title}"`);
    expect(two).toMatch(/Ad spend ÷ paid orders/i);
    expect(two).not.toContain(t.calc.only);
    expect(fields({ measures: ['ads.spend', 'sales.orders'], calc: { op: 'divide', a: 'ads.spend', b: 'sales.orders', only: false } })).toContain(t.calc.only);
  });

  it('sets the goal of a calculation shown alone in its own unit', () => {
    const html = fields({ kind: 'number', measures: ['sales.revenue', 'ads.spend'], calc: { op: 'percent', a: 'ads.spend', b: 'sales.revenue', only: true }, target: 20 });
    expect(html).toContain('value="20"');
    expect(html).toContain('>%<');
    expect(html).not.toContain('>INR<');
  });

  it('shows lines, shares and cell styles only on the types that draw them', () => {
    const line = fields({ lines: ['average', 'trend'] });
    expect(line).toContain(`aria-label="${t.lines.label}"`);
    expect(count(line, 'type="checkbox" class="peer sr-only" checked=""')).toBe(2);
    expect(line).not.toContain(t.share);
    expect(fields({ split: 'channel' })).not.toContain(`aria-label="${t.lines.label}"`);
    const stacked = fields({ kind: 'stacked', split: 'channel' });
    expect(stacked).toContain(t.share);
    expect(stacked).not.toContain(`aria-label="${t.cells.label}"`);
    expect(fields({ kind: 'table' })).toContain(`aria-label="${t.cells.label}"`);
  });

  it('names every colour', () => {
    const html = fields({ color: 3 });
    for (const name of Object.values(t.colours).slice(1)) expect(html).toContain(`aria-label="${name}"`);
  });
});

describe('chart types', () => {
  it('gives every type data it can draw, for every figure, or none at all', () => {
    for (const measure of MEASURE_IDS) for (const kind of VIZ_KINDS) {
      const next = asKind(newCard('c', { measures: [measure] }), kind);
      if (!next) continue;
      expect([measure, kind, next.kind, misfit(kind, shapeOf(next))]).toEqual([measure, kind, kind, null]);
      expect(next.measures[0]).toBe(measure);
    }
    // New chats over time, the first chart most people make: only a map has no data for it.
    expect(VIZ_KINDS.filter((kind) => !asKind(newCard('c'), kind))).toEqual(['map']);
    expect(VIZ_KINDS.filter((kind) => !asKind(newCard('c', { measures: ['sales.revenue'] }), kind))).toEqual([]);
  });

  it('changes as little of the data as it can', () => {
    const set = (patch: Partial<DashboardCard>, kind: VizKind) => {
      const next = asKind(newCard('c', patch), kind);
      return next && [next.measures, next.group, next.split];
    };
    expect(set({}, 'columns')).toEqual([['chats.new'], 'time', null]);
    expect(set({}, 'pie')).toEqual([['chats.new'], 'channel', null]);
    expect(set({}, 'stacked')).toEqual([['chats.new'], 'time', 'channel']);
    expect(set({}, 'combo')).toEqual([['chats.new', 'chats.resolved'], 'time', null]);
    expect(set({}, 'radar')).toEqual([['chats.new'], 'weekday', null]);
    expect(set({ measures: ['sales.orders', 'sales.revenue'], group: 'product' }, 'donut')).toEqual([['sales.orders'], 'orderSource', null]);
    // An average has no parts, so it cannot be a pie.
    expect(set({ measures: ['chats.firstReply'] }, 'pie')).toBeNull();
    // The real answer had two groups, one short of a radar.
    const channels = newCard('c', { group: 'channel', kind: 'bars' });
    expect(asKind(channels, 'radar', { ...shapeOf(channels), rows: 2 })?.group).toBe('weekday');
  });

  it('keeps the ones that cannot be shown reachable, with one tab stop on the chosen one', () => {
    const html = render(<KindRow kind="line" shape={shapeOf(newCard('c'))} canPick={(kind) => kind !== 'map'} onPick={() => {}} />);
    expect(count(html, 'role="radio"')).toBe(VIZ_KINDS.length);
    expect(count(html, 'aria-checked="true"')).toBe(1);
    expect(count(html, 'tabindex="0"')).toBe(1);
    expect(count(html, 'aria-disabled="true"')).toBe(1);
    expect(html).not.toContain(' disabled=""');
  });
});

describe('card of words', () => {
  it('needs a heading or a text, and stays a card of words without one', () => {
    const card = newCard('c', { note: '' });
    expect(withWords(card, ' ', '\n')).toBeNull();
    expect(withWords(card, ' Plan ', '')).toMatchObject({ title: 'Plan', note: '' });
    expect(withWords(card, '', 'Call them ')).toMatchObject({ title: '', note: 'Call them' });
  });
});
