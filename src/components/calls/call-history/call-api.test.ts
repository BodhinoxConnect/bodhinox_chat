import { describe, expect, it, vi } from 'vitest';

import type { CallListItem } from '@/lib/calls/call-list';
import { appendCalls, callsQuery, datesValid, fetchCallPage, fetchCallsExport, NO_FILTERS } from './call-api';

const item = (id: string) => ({ id }) as CallListItem;
const pages = (...bodies: unknown[]) => vi.fn(async (url: string) => (url ? Response.json(bodies.shift()) : Response.error()));

describe('call history requests', () => {
  it('sends the tab, the filters, and workspace days as instants with the last day included', () => {
    for (const tab of ['all', 'missed', 'incoming', 'outgoing'] as const) expect(callsQuery({ ...NO_FILTERS, tab }, 'UTC')).toBe(`tab=${tab}`);
    const params = new URLSearchParams(callsQuery({ tab: 'incoming', number: 'n1', agent: 'u1', from: '2027-01-01', to: '2027-01-31' }, 'Asia/Kolkata'));
    expect(Object.fromEntries(params)).toEqual({ tab: 'incoming', number_id: 'n1', agent_id: 'u1', from: '2026-12-31T18:30:00.000Z', to: '2027-01-31T18:30:00.000Z' });
    // Nobody answered a missed call: the teammate is not sent.
    expect(callsQuery({ ...NO_FILTERS, tab: 'missed', agent: 'u1' }, 'UTC')).toBe('tab=missed');
  });

  it('checks the dates before asking', () => {
    expect(datesValid({ from: '2027-01-02', to: '2027-01-01' })).toBe(false);
    expect(datesValid({ from: '2026-01-01', to: '2027-01-02' })).toBe(false);
    expect(datesValid({ from: '2027-01-01', to: '2027-01-01' })).toBe(true);
    expect(datesValid({ from: '2020-01-01', to: '' })).toBe(true);
  });

  it('follows next_cursor, and goes past an empty phase once', async () => {
    const one = pages({ calls: [item('a')], next_cursor: 'c2' });
    expect(await fetchCallPage(one, 'tab=all', 'c 1')).toEqual({ calls: [item('a')], next_cursor: 'c2' });
    expect(one.mock.calls.map(([url]) => url)).toEqual(['/api/calls?tab=all&cursor=c%201']);
    const empty = pages({ calls: [], next_cursor: 'p1' }, { calls: [item('b')], next_cursor: null });
    expect((await fetchCallPage(empty, 'tab=missed', null)).calls).toEqual([item('b')]);
    expect(empty.mock.calls.map(([url]) => url)).toEqual(['/api/calls?tab=missed', '/api/calls?tab=missed&cursor=p1']);
    await expect(fetchCallPage(async () => new Response(null, { status: 500 }), 'tab=all', null)).rejects.toThrow('500');
    expect(appendCalls([item('a'), item('b')], [item('b'), item('c')]).map((c) => c.id)).toEqual(['a', 'b', 'c']);
  });

  it('names why an export was refused', async () => {
    const reply = (status: number, body: unknown) => fetchCallsExport(async () => Response.json(body, { status }), 'tab=all');
    expect(await reply(400, { code: 'too_many' })).toBe('exportTooMany');
    expect(await reply(403, { error: 'Forbidden' })).toBe('exportForbidden');
    expect(await reply(429, {})).toBe('exportFailed');
    expect(await fetchCallsExport(async () => { throw new Error('offline'); }, '')).toBe('exportFailed');
    expect(await fetchCallsExport(async () => new Response('csv'), '')).toBeInstanceOf(Blob);
  });
});
