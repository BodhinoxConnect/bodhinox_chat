// CRM details beside the chat (v2.1-h): every state of one record as plain text, nothing without the switch, and the client's single
// automatic refresh and its looks after a refresh or an add.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ channels: null as null | Record<string, unknown>, fetch: vi.fn() }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.channels }) }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch: h.fetch }));

import type { CrmPanelRecord } from '@/lib/integrations/crm/providers';
import CrmSection, { CrmRecordView, type CrmRecordViewProps } from './crm-section';
import { answered, openCrmPanel, POLL_DELAYS_MS } from './crm-panel-client';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC" now={new Date('2026-12-18T10:00:00Z')}>{node}</NextIntlClientProvider>);
const RECORD: CrmPanelRecord = {
  provider: 'hubspot', connection: 'active', linked: true, name: 'Asha Rao', owner: 'Ravi', stage: 'Lead', company: 'Shop', last_activity: '2026-12-01T00:00:00.000Z',
  extra: [{ label: 'Size', value: '42' }], url: 'https://app.hubspot.com/contacts/1/record/0-1/2', error: null, synced_at: '2026-12-18T09:55:00.000Z',
  tried_at: '2026-12-18T09:55:00.000Z', stale: false, push: null, has_phone: true, can_act: true,
};
const view = (over: Partial<CrmPanelRecord> = {}, props: Partial<CrmRecordViewProps> = {}) =>
  render(<CrmRecordView record={{ ...RECORD, ...over }} onAct={() => {}} {...props} />);

beforeEach(() => { h.fetch.mockReset(); h.channels = null; });
afterEach(() => { vi.useRealTimers(); });

describe('CRM section view', () => {
  it('renders nothing and asks nothing while no CRM is switched on', () => {
    expect(render(<CrmSection contactId="c1" variant="panel" />)).toBe('');
    h.channels = { crm: true };
    expect(render(<CrmSection contactId="c1" variant="card" />)).toBe('');
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('shows a linked record with its rows, chosen fields, time and link', () => {
    const html = view();
    for (const text of ['Asha Rao', 'Owner', 'Ravi', 'Stage', 'Lead', 'Company', 'Shop', 'Last activity', 'Size', '42', 'Updated 5 minutes ago', 'Open in HubSpot'])
      expect(html).toContain(text);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Refresh"');
    expect(view({ name: null })).toContain('Linked record');
    expect(view({ synced_at: null })).toContain('Not read yet');
  });

  it('keeps old values with the reason when the record is missing, fields are refused or the CRM did not answer', () => {
    expect(view({ error: 'record_missing' })).toContain('This record is no longer in HubSpot');
    expect(view({ error: 'fields_refused' })).toContain('Some chosen fields could not be read.');
    const down = view({ error: 'unreachable' });
    expect(down).toContain('HubSpot did not answer');
    expect(down).toContain('Asha Rao');
  });

  it('offers Add for an unlinked contact, and says why it cannot or did not work', () => {
    const unlinked = { linked: false, name: null, owner: null, stage: null, company: null, last_activity: null, extra: [], url: null, synced_at: null, tried_at: null };
    const add = view(unlinked);
    expect(add).toContain('Add to HubSpot');
    expect(add).toContain('We look for this person first');
    const noPhone = view({ ...unlinked, has_phone: false });
    expect(noPhone).toMatch(/<button[^>]*disabled=""[^>]*>Add to HubSpot/);
    expect(noPhone).toContain('Only contacts with a phone number can be added.');
    expect(view(unlinked, { busy: 'add' })).toContain('Adding…');
    const failed = view({ ...unlinked, push: { status: 'failed', code: 'rate_limited', updated_at: RECORD.tried_at! } });
    expect(failed).toContain('Not added: The CRM had too many requests');
    expect(failed).toContain('Try again');
    expect(view({ ...unlinked, push: { status: 'skipped', code: 'turned_off', updated_at: RECORD.tried_at! } })).not.toContain('Not added');
    const unknown = view({ ...unlinked, push: { status: 'unknown', code: 'outcome_unknown', updated_at: RECORD.tried_at! } });
    expect(unknown).toContain('Not sure it arrived. An admin must check it under Needs review.');
    expect(unknown).not.toContain('<button');
    // "Marked as sent" is said only for that code; a done send whose link has gone (moved by a merge) shows the plain Add button.
    expect(view({ ...unlinked, push: { status: 'done', code: 'marked_sent', updated_at: RECORD.tried_at! } })).toContain('Marked as sent, but this person was not found');
    const gone = view({ ...unlinked, push: { status: 'done', code: 'created', updated_at: RECORD.tried_at! } });
    expect(gone).not.toContain('Marked as sent');
    expect(gone).toContain('Add to HubSpot');
  });

  it('a connection that needs a sign-in and a viewer show values only', () => {
    const attention = view({ connection: 'token_invalid', can_act: false, error: 'unreachable' });
    expect(attention).toContain('Ask an admin to reconnect');
    expect(attention).toContain('Asha Rao');
    expect(attention).not.toMatch(/<button|did not answer/);
    const viewer = view({ can_act: false });
    expect(viewer).not.toContain('<button');
    expect(view({ linked: false, can_act: false })).not.toContain('<button');
  });

  it('shows CRM text as text: no HTML, and no link but an https page', () => {
    const html = view({ name: '<b>x</b>', extra: [{ label: '<i>L</i>', value: 'javascript:alert(1)' }], url: 'javascript:alert(1)' });
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).not.toContain('<b>x');
    expect(html).not.toContain('href="javascript');
    expect(html).not.toContain('Open in HubSpot');
    expect(view({ url: 'http://app.hubspot.com/x' })).not.toContain('Open in HubSpot');
    expect(view({}, { slow: true })).toContain('This is taking longer than usual.');
  });
});

describe('CRM panel client', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it('asks once for a stale copy, then looks again until the answer is there', async () => {
    vi.useFakeTimers();
    const requested = '2026-12-18T10:00:00.000Z';
    h.fetch.mockResolvedValueOnce(json({ records: [{ ...RECORD, stale: true }] }));
    h.fetch.mockResolvedValueOnce(json({ queued: true, requested_at: requested }, 202));
    const states: unknown[] = [];
    const panel = openCrmPanel('c1', h.fetch, (s) => states.push(s));
    await panel.reload();
    expect(h.fetch.mock.calls[1][0]).toBe('/api/contacts/c1/crm/hubspot/refresh');
    expect(JSON.parse(h.fetch.mock.calls[1][1].body)).toEqual({ auto: true });
    h.fetch.mockResolvedValue(json({ records: [{ ...RECORD, stale: true }] }));
    await panel.reload();
    expect(h.fetch.mock.calls.filter(([url]) => String(url).endsWith('/refresh'))).toHaveLength(1);
    const before = h.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_DELAYS_MS[0]);
    expect(h.fetch.mock.calls.length).toBe(before + 1);
    h.fetch.mockResolvedValue(json({ records: [{ ...RECORD, tried_at: '2026-12-18T10:00:03.000Z' }] }));
    await vi.advanceTimersByTimeAsync(POLL_DELAYS_MS[1]);
    const done = h.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fetch.mock.calls.length).toBe(done);
    panel.close();
  });

  it('gives up after the last look and says so for a refresh someone pressed', async () => {
    vi.useFakeTimers();
    h.fetch.mockResolvedValueOnce(json({ queued: true, requested_at: '2026-12-18T10:00:00.000Z' }, 202));
    h.fetch.mockResolvedValue(json({ records: [RECORD] }));
    let last: { slow: Record<string, boolean>; busy: Record<string, string> } | null = null;
    const panel = openCrmPanel('c1', h.fetch, (s) => { last = s as never; });
    await panel.act('hubspot', 'refresh');
    expect(last!.busy.hubspot).toBe('refresh');
    await vi.advanceTimersByTimeAsync(POLL_DELAYS_MS.reduce((a, b) => a + b, 0));
    expect(h.fetch).toHaveBeenCalledTimes(1 + POLL_DELAYS_MS.length);
    expect(last!.slow.hubspot).toBe(true);
    expect(last!.busy.hubspot).toBeUndefined();
    panel.close();
  });

  it('stops looking when closed', async () => {
    vi.useFakeTimers();
    h.fetch.mockResolvedValueOnce(json({ queued: true, requested_at: '2026-12-18T10:00:00.000Z' }, 202));
    h.fetch.mockResolvedValue(json({ records: [RECORD] }));
    const panel = openCrmPanel('c1', h.fetch, () => {});
    await panel.act('hubspot', 'add');
    panel.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('knows when an add or a refresh has its answer', () => {
    const at = '2026-12-18T10:00:00.000Z';
    expect(answered({ ...RECORD, tried_at: '2026-12-18T09:00:00.000Z', synced_at: null }, 'refresh', at)).toBe(false);
    expect(answered({ ...RECORD, tried_at: at }, 'refresh', at)).toBe(true);
    const unlinked = { ...RECORD, linked: false };
    expect(answered({ ...unlinked, push: { status: 'working', code: null, updated_at: '2026-12-18T10:00:01.000Z' } }, 'add', at)).toBe(false);
    expect(answered({ ...unlinked, push: { status: 'failed', code: 'rejected', updated_at: '2026-12-18T10:00:01.000Z' } }, 'add', at)).toBe(true);
    expect(answered({ ...unlinked, push: { status: 'failed', code: 'rejected', updated_at: '2026-12-18T09:00:00.000Z' } }, 'add', at)).toBe(false);
    expect(answered(RECORD, 'add', at)).toBe(true);
    expect(answered(undefined, 'add', at)).toBe(true);
  });
});
