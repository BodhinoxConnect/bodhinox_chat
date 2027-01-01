// Backlog 79 on screen: when a waiting campaign goes on, the limit per number, and the wizard's days and refusals.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ buttons: [] as Props[], error: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: h.error } }));
vi.mock('@/components/ui/button', () => ({ Button: (p: Props) => { h.buttons.push(p); return <button disabled={p.disabled as boolean} aria-label={p['aria-label'] as string}>{p.children}</button>; } }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (p: Props) => <select data-options={(p.options as { label: string }[]).map((o) => o.label).join('|')} /> }));
vi.mock('@/components/ui/dialog', () => {
  const pass = ({ children }: Props) => <div>{children}</div>;
  return { Dialog: pass, DialogContent: pass, DialogDescription: pass, DialogFooter: pass, DialogHeader: pass, DialogTitle: pass };
});

import messages from '../../../messages/en.json';
import type { NumberDailyLimit } from '@/lib/broadcasts/daily-limit-flag';
import { formatDate } from '@/lib/format/date';
import { availableActions } from './broadcast-actions';
import { wholeNumber } from './cost-cap-dialog';
import { DailyLimitNote } from './daily-limit-note';
import { canGoOnNow, dailyLimitPlan, goesOnText, waitsForNextDay, waitText } from './daily-limit-ui';
import { DailyLimitDialog, DailyLimitRows, DailyLimits } from './daily-limits';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>{node}</NextIntlClientProvider>);
const number = (over: Partial<NumberDailyLimit> = {}): NumberDailyLimit =>
  ({ id: 'n1', name: 'Main shop', phone: '+91 1', per_day: 2000, used_today: 300, meta_per_day: 10_000, ...over });
const press = (label: string) => (h.buttons.find((b) => JSON.stringify(b.children).includes(label))!.onClick as () => unknown)();

beforeEach(() => { h.buttons = []; h.error.mockClear(); });

describe('when a waiting campaign goes on', () => {
  const zone = 'Asia/Kolkata';
  const said = (until: string, now: string, timeZone = zone) =>
    goesOnText(until, (key, values) => `${key} ${Object.values(values ?? {}).join(' ')}`, timeZone, (value, style) => formatDate(value, { style, timeZone, locale: 'en-GB' }), new Date(now));

  it('names the day by the calendar of the workspace, not of the machine', () => {
    // 03:30 UTC is 09:00 in India.
    expect(said('2027-04-12T03:30:00Z', '2027-04-11T18:29:00Z')).toBe('waitsTomorrow 9:00');
    // One minute later it is past midnight in India, and still the day before in UTC.
    expect(said('2027-04-12T03:30:00Z', '2027-04-11T18:31:00Z')).toBe('waitsToday 9:00');
    expect(said('2027-04-13T03:30:00Z', '2027-04-11T10:00:00Z')).toMatch(/^waitsOn 13 Apr.* 9:00$/);
    // The night the clocks change in London, a day of 23 hours.
    expect(said('2027-03-28T08:00:00Z', '2027-03-27T23:30:00Z', 'Europe/London')).toBe('waitsTomorrow 9:00');
  });

  it('is only said of a sending campaign whose time has not come', () => {
    const now = new Date('2027-04-11T10:00:00Z');
    expect(waitsForNextDay({ status: 'sending', waiting_until: '2027-04-12T03:30:00Z' }, now)).toBe(true);
    expect(waitsForNextDay({ status: 'paused', waiting_until: '2027-04-12T03:30:00Z' }, now)).toBe(false);
    expect(waitsForNextDay({ status: 'sending', waiting_until: '2027-04-11T03:30:00Z' }, now)).toBe(false);
    expect(waitsForNextDay({ status: 'sending', waiting_until: null }, now)).toBe(false);
    expect(waitsForNextDay({ status: 'sending' }, now)).toBe(false);
    // Backlog 92: one that could not send names its next try, and can be hurried.
    const soon = new Date(Date.now() + 3_600_000).toISOString(), text = (key: string, values?: Record<string, string | number>) => `${key} ${Object.values(values ?? {}).join(' ')}`;
    expect(waitText({ waiting_reason: 'retry' }, soon, text, text, 'UTC', (value, style) => `${style}:${value}`)).toBe(`nextTry datetime:${soon}`);
    expect(waitText({ waiting_reason: 'local_time' }, soon, text, text, 'UTC', (value, style) => `${style}:${value}`)).toMatch(/^waits/);
    expect(canGoOnNow({ status: 'sending', waiting_until: soon, waiting_reason: 'retry' })).toBe(true);
    // Backlog 262: not one that waits because Instagram limits its account.
    expect(canGoOnNow({ status: 'sending', waiting_until: soon, waiting_reason: 'retry', channel: 'instagram' })).toBe(false);
  });

  it('the list offers "Go on now" only then, beside Pause and Cancel remaining, and only to who may send', () => {
    const b = { id: 'b', name: 'Promo', status: 'sending' as const, failed_count: 0, total_recipients: 3, kind: 'standard' as const, waiting_until: new Date(Date.now() + 60_000).toISOString() };
    expect(availableActions(b, { canSend: true })).toEqual(['open', 'pause', 'goOnNow', 'cancelRemaining', 'duplicate', 'delete']);
    expect(availableActions({ ...b, waiting_until: null }, { canSend: true })).not.toContain('goOnNow');
    expect(availableActions(b, { canSend: false })).toEqual(['open']);
    expect(availableActions(b, { canSend: true, inDetail: true })).not.toContain('goOnNow');
    // An API campaign can only be cancelled, and only while it waits.
    expect(availableActions({ ...b, kind: 'api' }, { canSend: true })).toEqual(['open', 'goOnNow', 'cancelRemaining', 'delete']);
    expect(availableActions({ ...b, kind: 'api', waiting_until: null }, { canSend: true })).not.toContain('cancelRemaining');
  });
});

describe('the limits on the Campaigns page', () => {
  const rows = (numbers: NumberDailyLimit[], isAdmin: boolean) => { h.buttons = []; return html(<DailyLimitRows numbers={numbers} isAdmin={isAdmin} onEdit={vi.fn()} />); };

  it('shows nothing before (or without) an answer, without numbers, and to agents without a limit', () => {
    expect(html(<DailyLimits isAdmin />)).toBe('');
    expect(rows([], true)).toBe('');
    expect(rows([number({ per_day: null })], false)).toBe('');
    // A number whose phone this member does not get, and without a name, still has a readable row.
    expect(rows([number({ name: null, phone: null, id: 'abcdef12-0000-4000-8000-000000000000' })], false)).toMatch(/abcdef12.*2,000/);
  });

  it('shows a limit to everyone and says what counts; only admins change it', () => {
    const agent = rows([number()], false);
    expect(agent).toContain('Main shop: 300 of 2,000 campaign messages today');
    expect(agent).toContain('All campaigns of the number count together; flows, inbox chats and single API messages do not.');
    expect(h.buttons).toEqual([]);
    expect(rows([number()], true)).toContain('aria-label="Edit: Main shop"');
    expect(h.buttons).toHaveLength(1);
  });

  it('gives admins one button for all numbers without a limit', () => {
    const onEdit = vi.fn();
    const free = [number({ id: 'n2', per_day: null }), number({ id: 'n3', per_day: null })];
    expect(html(<DailyLimitRows numbers={[number(), ...free]} isAdmin onEdit={onEdit} />).match(/Set a daily campaign limit/g)).toHaveLength(1);
    press('Set a daily');
    expect(onEdit).toHaveBeenCalledWith(free);
  });

  it('the dialog: a choice only among several numbers, No limit only for a set one, and a warning above Meta', async () => {
    const onSave = vi.fn(async () => {}), onClose = vi.fn();
    const dialog = (numbers: NumberDailyLimit[]) => { h.buttons = []; return html(<DailyLimitDialog numbers={numbers} onSave={onSave} onClose={onClose} />); };
    const fresh = dialog([number({ per_day: null }), number({ id: 'n2', name: null, per_day: null })]);
    expect(fresh).toContain('data-options="Main shop|+91 1"');
    expect(fresh).not.toContain('No limit');
    expect(h.buttons.at(-1)!.disabled).toBe(true);
    const set = dialog([number({ per_day: 20_000 })]);
    expect(set).not.toContain('<select');
    expect(set).toContain('10,000 people in any 24 hours');
    await press('No limit');
    expect(onSave).toHaveBeenLastCalledWith('n1', null);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog([number()])).not.toContain('24 hours');
    await (h.buttons.at(-1)!.onClick as () => Promise<void>)();
    expect(onSave).toHaveBeenLastCalledWith('n1', 2000);
    onSave.mockRejectedValueOnce(new Error('no'));
    onClose.mockClear();
    await (h.buttons.at(-1)!.onClick as () => Promise<void>)();
    expect(onClose).not.toHaveBeenCalled();
    expect(h.error).toHaveBeenCalledWith('Could not save. Try again.');
  });

  it('explains an amount outside the range', () => {
    expect(html(<DailyLimitDialog numbers={[number({ per_day: 1_000_001 })]} onSave={vi.fn()} onClose={vi.fn()} />))
      .toMatch(/aria-invalid="true".*role="alert"[^>]*>Enter a whole number from 1 to 1,000,000\./);
  });

  it('reads whole numbers as people type them', () => {
    expect([' 2000 ', '2,000', '1,00,000', '5.0', '0'].map(wholeNumber)).toEqual([2000, 2000, 100_000, 5, 0]);
    expect(['', '1.5', '-1', '2,00', 'abc', '1e3'].map(wholeNumber)).toEqual([null, null, null, null, null, null]);
  });
});

describe('the days in the wizard', () => {
  const now = new Date('2027-04-11T10:00:00Z'); // 15:30 in India
  const plan = (over: Partial<Parameters<typeof dailyLimitPlan>[0]> = {}) => dailyLimitPlan({
    people: 10_000, own: { perDay: 2000, usedToday: 0 }, start: now, windowStart: null, timeZone: 'Asia/Kolkata', offerEnds: [], now, ...over });
  const note = (over: Partial<React.ComponentProps<typeof DailyLimitNote>> = {}) =>
    html(<DailyLimitNote people={10_000} perDay={2000} metaPerDay={10_000} plan={plan()} {...over} />);

  it('counts what is used today only for a campaign that starts today', () => {
    expect(plan()).toEqual({ days: 5, refusal: null });
    expect(plan({ own: { perDay: 2000, usedToday: 500 } }).days).toBe(6);
    expect(plan({ own: { perDay: 2000, usedToday: 500 }, start: new Date('2027-04-12T03:30:00Z') }).days).toBe(5);
    // Tomorrow in India, though the same day in UTC.
    expect(plan({ own: { perDay: 2000, usedToday: 500 }, start: new Date('2027-04-11T19:00:00Z') }).days).toBe(5);
  });

  it('refuses more than 30 days', () => {
    expect(plan({ people: 60_000 })).toEqual({ days: 30, refusal: null });
    expect(plan({ people: 60_001 })).toEqual({ days: 31, refusal: 'tooLong' });
  });

  it('refuses an offer that is over when the last day starts, at the window or 09:00', () => {
    const ends = (at: string, windowStart: number | null = null) => plan({ people: 4000, offerEnds: [Date.parse(at)], windowStart }).refusal;
    expect(ends('2027-04-12T03:30:00Z')).toBe('offerTooEarly');
    expect(ends('2027-04-12T03:31:00Z')).toBeNull();
    expect(ends('2027-04-12T03:31:00Z', 10 * 60)).toBe('offerTooEarly');
    expect(plan({ people: 2000, offerEnds: [now.getTime()] }).refusal).toBeNull();
  });

  it('says the people, the days and how Meta counts, and nothing for one day', () => {
    const out = note();
    expect(out).toContain('10,000 people, about 5 days');
    expect(out).toContain('Meta counts its own limit over any 24 hours');
    expect(out).not.toContain('role=');
    expect(note({ people: 5, plan: plan({ people: 5 }) })).not.toContain('<p');
  });

  it('warns above Meta and says why it cannot be sent', () => {
    expect(note({ perDay: 20_000 })).toContain("above Meta&#x27;s: 10,000 people");
    expect(note({ perDay: 20_000, metaPerDay: null })).not.toContain('above Meta');
    expect(note({ plan: { days: 31, refusal: 'tooLong' } })).toMatch(/id="campaign-daily-limit-refused" role="alert"[^>]*>This campaign needs about 31 days.*the most is 30 days/);
    expect(note({ plan: { days: 2, refusal: 'offerTooEarly' } })).toMatch(/role="alert"[^>]*>The offer ends before the last day/);
  });
});
