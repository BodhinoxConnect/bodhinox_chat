// v3.0-c: the holidays, hours and shifts card: hidden while the switch is off, read-only without rights; the away mode rows.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import en from '../../../../messages/en.json';
import { HolidaysGroup, HoursExceptionsCard, loadHours, sendHours } from './hours-exceptions-card';
import { AwayModeRows } from './working-hours-card';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ Settings: en.Settings, UiKit: en.UiKit }} timeZone="America/New_York">{node}</NextIntlClientProvider>);
const holidays = [{ id: 'a', name: 'Republic Day', date: '2027-01-26', yearly: true }, { id: 'b', name: 'Office move', date: '2027-03-01', yearly: false }];

beforeEach(() => { h.authFetch.mockReset(); });

describe('hours exceptions card', () => {
  it.each([404, 403, 500])('stays hidden on %i', async (status) => {
    h.authFetch.mockResolvedValue(new Response('{}', { status }));
    expect(await loadHours()).toBeNull();
    expect(render(<HoursExceptionsCard canEdit />)).toBe('');
  });
  it('shows a holiday as the written calendar day, whatever the zone', () => {
    const html = render(<HolidaysGroup canEdit holidays={holidays} onChange={() => {}} />);
    expect(html).toContain('January 26');
    expect(html).toContain('March 1, 2027');
    expect(html).toContain('Remove Republic Day');
  });
  it('is read-only without edit rights', () => {
    const html = render(<HolidaysGroup canEdit={false} holidays={holidays} onChange={() => {}} />);
    expect(html).toContain('Office move');
    expect(html).not.toContain('Remove Office move');
    expect(html).not.toContain('type="date"');
  });
  it("throws a refused save with the server's text", async () => {
    h.authFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'That date is already a holiday.' }), { status: 409 }));
    await expect(sendHours('holidays', 'POST', {})).rejects.toThrow('That date is already a holiday.');
  });
  it('offers both away reply modes', () => {
    const html = render(<AwayModeRows value="note" disabled={false} onChange={() => {}} />);
    expect(html).toContain('Send the away reply to the customer');
    expect(html).toContain('the customer gets nothing');
  });
});
