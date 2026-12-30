// Availability (backlog 315): what the page says about time that was not measured, who is told to turn it on, and the downloads.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ csv: [] as unknown[][], clicks: [] as (() => void)[] }));
vi.mock('./csv', async (original) => ({ ...(await original<typeof import('./csv')>()), downloadCsv: (...args: unknown[]) => { h.csv.push(args); return ''; } }));
vi.mock('./context', () => ({ useAnalyticsFilters: () => ({ options: null, rangeQuery: '' }), useChartPictures: () => false }));
// There is no browser here: the download is kept, to be pressed after the render.
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => {
    if (onClick) h.clicks.push(onClick);
    return <button type="button">{children}</button>;
  },
}));

import en from '../../../../messages/en.json';
import { AvailabilityView, MemberAvailabilityView } from './availability';

type Data = Parameters<typeof AvailabilityView>[0]['data'];
const on = { enabled: true, since: '2026-12-02T20:00:00Z', changedAt: '2026-12-02T20:00:00Z' };
const off = { enabled: false, since: '2026-12-02T20:00:00Z', changedAt: '2026-12-10T12:00:00Z' };
const data = (over: Partial<Data['availability']>): Data => ({
  range: { startDay: '2026-12-01', endDay: '2026-12-26', timezone: 'Asia/Kolkata' },
  availability: { recording: on, earlier: false, canManage: false, people: [], ...over },
});
const render = (node: ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>);
const team = (over: Partial<Data['availability']>) => render(<AvailabilityView data={data(over)} onOpen={() => {}} />);
const asha = { userId: 'u1', name: '=Asha', online: 3660, away: 0, busy: 90 };
const ravi = { userId: 'u2', name: null, online: null, away: null, busy: null };
beforeEach(() => Object.assign(h, { csv: [], clicks: [] }));

it('shows a dash, not zero, for somebody without a recorded time, and the day it began in the workspace’s zone', () => {
  const html = team({ people: [asha, ravi] });
  for (const text of ['1h 1m', 'Unnamed member', 'time in the app, not working time', 'Measured since Dec 3, 2026.', 'background tab']) expect(html).toContain(text);
  expect(html.match(new RegExp(`>${en.Analytics.duration.none}<`, 'g'))).toHaveLength(3);
  expect(html).not.toContain('days can be missing');
  h.clicks[0]();
  expect(h.csv[0][1]).toEqual(['Member', 'Online (minutes)', 'Away (minutes)', 'Busy (minutes)']);
  expect(h.csv[0][2]).toEqual([['=Asha', 61, 0, 2], ['Unnamed member', '', '', '']]);
});

it('says when it stopped and that days can be missing', () => {
  const html = team({ recording: off, earlier: true, people: [asha] });
  for (const text of ['days can be missing', 'Recording stopped on Dec 10, 2026.']) expect(html).toContain(text);
});

it('tells only somebody who can turn it on that it is off', () => {
  for (const recording of [null, off]) {
    expect(team({ recording, people: [ravi] })).toBe('');
    const html = team({ recording, people: [ravi], canManage: true });
    for (const text of ['Recording is off', 'href="/settings?tab=members"']) expect(html).toContain(text);
  }
  expect(team({ people: [ravi] })).toContain('No time recorded in this period');
});

it('lists a person’s days with the first and last time in the workspace’s zone', () => {
  const days = [{ day: '2026-12-03', online: 3600, away: 0, busy: 60, first: '2026-12-02T20:30:00Z', last: '2026-12-03T12:35:00Z' }];
  const html = render(<MemberAvailabilityView data={data({ days })} member="Asha" />);
  for (const text of ['Dec 3, 2026', '2:00', '6:05', '1h 0m', 'tabindex="0"']) expect(html).toContain(text);
  h.clicks[0]();
  expect(h.csv[0][2]).toEqual([['Asha', '2026-12-03', '02:00', '18:05', 60, 0, 1]]);
  expect(render(<MemberAvailabilityView data={data({ days: [] })} member="Asha" />)).toBe('');
});
