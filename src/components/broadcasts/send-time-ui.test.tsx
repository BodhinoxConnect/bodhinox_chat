// Backlog 92 on screen: the wizard's time of day, why it cannot be used, and what a waiting campaign offers.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ selects: [] as Props[], pickers: [] as Props[] }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (p: Props) => { h.selects.push(p); return null; } }));
vi.mock('@/components/ui/date-picker', () => ({ TimePicker: (p: Props) => { h.pickers.push(p); return null; }, DatePicker: () => null }));

import messages from '../../../messages/en.json';
import { DEFAULT_SEND_TIME } from '@/lib/broadcasts/local-time-flag';
import { availableActions } from './broadcast-actions';
import { dailyLimitPlan } from './daily-limit-ui';
import { SendTimeField, sendTimeProblem } from './send-time-field';

const preview = { unknownZone: 1, nextDay: 2, extraDays: 1, lastAt: '2027-06-02T04:30:00.000Z' };
const onChange = vi.fn();
const show = (over: Partial<React.ComponentProps<typeof SendTimeField>> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
    <SendTimeField value={DEFAULT_SEND_TIME} onChange={onChange} preview={preview} zone="Asia/Kolkata" problem={null} blocked={null} planAllows {...over} />
  </NextIntlClientProvider>);
beforeEach(() => { h.selects.length = 0; h.pickers.length = 0; onChange.mockClear(); });

it('offers three choices, keeps the times when the kind changes, and says who gets it when', () => {
  const page = show();
  expect(page).toContain('For 1 person the number does not tell the time zone; Asia/Kolkata is used.');
  expect(page).toContain('For 2 people the time is already over that day');
  const [select] = h.selects as { value: string; options: { value: string }[]; onValueChange: (v: string) => void }[];
  expect([select.value, select.options.map((o) => o.value)]).toEqual(['local', ['', 'local', 'best']]);
  select.onValueChange('best');
  select.onValueChange('');
  expect(onChange.mock.calls).toEqual([[{ mode: 'best', start: 600, latest: 1200 }], [null]]);
  (h.pickers[1].onChange as (v: string) => void)('18:30');
  expect(onChange).toHaveBeenLastCalledWith({ mode: 'local', start: 600, latest: 1110 });
});

it('best times are not promised to anybody by number, and a blocked or refused choice says why', () => {
  expect(show({ value: { ...DEFAULT_SEND_TIME, mode: 'best' }, preview: { ...preview, nextDay: null } })).toContain('For some people the time may already be over');
  expect(show({ value: null, blocked: 'holdout' })).toContain('holds people back');
  expect(h.selects.at(-1)!.disabled).toBe(true);
  expect(show({ problem: 'quiet' })).toMatch(/role="alert"[^>]*>Your quiet hours leave no time/);
});

it('refuses by the rules of the server', () => {
  const quiet = { start: '09:00', end: '20:00' };
  expect(sendTimeProblem(null, quiet, null, [])).toBeNull();
  expect(sendTimeProblem({ ...DEFAULT_SEND_TIME, latest: 630 }, null, null, [])).toBe('order');
  expect(sendTimeProblem(DEFAULT_SEND_TIME, quiet, null, [])).toBe('quiet');
  const last = Date.parse(preview.lastAt);
  expect([sendTimeProblem(DEFAULT_SEND_TIME, null, preview, [last]), sendTimeProblem(DEFAULT_SEND_TIME, null, preview, [last + 1])]).toEqual(['offer', null]);
  // With a daily limit: the extra day counts, and the offer lasts until the last day's people.
  const plan = (people: number, offerEnds: number[] = []) => dailyLimitPlan({ people, own: { perDay: 1, usedToday: 0 }, start: new Date('2027-06-01T06:00:00Z'), windowStart: null,
    timeZone: 'Asia/Kolkata', offerEnds, times: preview, now: new Date('2027-06-01T06:00:00Z') });
  expect([plan(29), plan(30)]).toEqual([{ days: 30, refusal: null }, { days: 31, refusal: 'tooLong' }]);
  expect([plan(2, [last + 86_400_000]).refusal, plan(2, [last + 86_400_001]).refusal]).toEqual(['offerTooEarly', null]);
});

it('"Go on now" is not offered while people wait for their own time', () => {
  const row = (waiting_reason: 'daily_limit' | 'local_time') => availableActions({ id: 'b', status: 'sending', waiting_until: new Date(Date.now() + 60_000).toISOString(), waiting_reason,
    total_recipients: 2, sent_count: 1, failed_count: 0 } as never, { canSend: true } as never);
  expect(row('daily_limit')).toContain('goOnNow');
  expect(row('local_time')).not.toContain('goOnNow');
});
