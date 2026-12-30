// The CRM values the AI proposes in a chat (v3.4-e): every state as plain text with the right buttons, and what is asked of our own API.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import type { CrmProposalDto } from '@/lib/ai/crm-proposal-decisions';
import { CrmProposalBanner, CrmProposalItem, CrmProposalList, loadCrmProposals, sendCrmProposal, type CrmProposals } from './crm-proposals';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const t = messages.Crm.proposals;
const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="Asia/Kolkata">{node}</NextIntlClientProvider>)
  .replaceAll('&#x27;', "'").replace(/<\/?bdi>/g, '');
const ITEM: CrmProposalDto = {
  id: 'p1', provider: 'hubspot', field: 'Team size', type: 'text', current: '12', value: '40', reason: 'we are 40 people now', message_id: 'm1', status: 'waiting', code: null,
  auto: false, record_proven: true, is_undo: false, can_decide: true, undo: null, decided_by: null, created_at: '2027-04-22T10:00:00Z', applied_at: null,
};
const view = (over: Partial<CrmProposalDto> = {}, props: { isAdmin?: boolean; recordUrl?: string | null } = {}) =>
  render(<CrmProposalItem item={{ ...ITEM, ...over }} busy={false} isAdmin={props.isAdmin ?? false} recordUrl={props.recordUrl ?? null} onAct={() => {}} />);
const buttons = (html: string) => [...html.matchAll(/<button[^>]*aria-label="([^"]*)"/g)].map((m) => m[1]);
const decided = { can_decide: false } as const;

describe('one proposal', () => {
  it('waiting: the field, both values, the words of the customer, Accept and Dismiss', () => {
    const html = view();
    for (const text of ['Team size', '12', '40', t.wrote, 'we are 40 people now']) expect(html).toContain(text);
    expect(buttons(html)).toEqual(['Accept: Team size', 'Dismiss: Team size']);
    expect(html).not.toContain(t.unproven);
    expect(view({ current: null })).toContain('Empty');
    expect(view({ value: null, reason: null })).toContain(t.gone);
  });

  it('shows values and reasons as text, never as HTML, and a day as a day in every time zone', () => {
    const html = view({ value: '<img src=x onerror=alert(1)>', reason: '<a href="https://bad.example">x</a>' });
    expect(html).not.toMatch(/<img|<a /);
    expect(view({ type: 'date', value: '2027-05-01', current: 'soon' })).toContain('May 1, 2027');
    expect(view({ type: 'date', current: 'soon' })).toContain('soon');
  });

  it('warns on Accept when the record is not proven, once', () => {
    const html = view({ record_proven: false, code: 'not_proven' });
    expect(html).toContain(t.unproven);
    expect(html).toMatch(/aria-label="Accept: Team size"[^>]*aria-describedby="crm-proposal-p1-warning"/);
    expect(html).not.toContain(t.codes.not_proven);
    expect(view({ code: 'not_proven' })).toContain(t.codes.not_proven);
  });

  it('says why an accepted one came back', () => {
    expect(view({ code: 'rate_limited' })).toContain('Not updated: The CRM had too many requests');
    expect(view({ code: 'something_new' })).toContain('Not updated: Unknown reason');
  });

  it('sending: no buttons; one that lost its job can be accepted again, not dismissed', () => {
    const html = view({ status: 'queued', ...decided });
    expect(html).toContain('Sending to HubSpot');
    expect(buttons(html)).toEqual([]);
    expect(buttons(view({ status: 'queued' }))).toEqual(['Try again: Team size']);
  });

  it('updated: by whom, and the old value back by a button or by hand', () => {
    const done = { status: 'applied', applied_at: '2027-04-22T10:00:00Z', ...decided } as const;
    const html = view({ ...done, undo: 'available' });
    expect(html).toContain('Updated in HubSpot · Apr 22, 2027');
    expect(html).toContain('Before');
    expect(html).not.toContain(t.auto);
    expect(buttons(html)).toEqual(['Put back the old value: Team size']);
    expect(view({ ...done, auto: true })).toContain(t.auto);
    const empty = view({ ...done, undo: 'manual', current: null }, { recordUrl: 'https://app.hubspot.com/r/1' });
    expect(empty).toContain('The field was empty before. Clear it in HubSpot.');
    expect(empty).toMatch(/<a href="https:\/\/app\.hubspot\.com\/r\/1" target="_blank" rel="noopener noreferrer"/);
    expect(buttons(empty)).toEqual([]);
    const choice = view({ ...done, undo: 'manual', current: 'Gold' });
    expect(choice).toContain('The old choice is no longer in HubSpot. Change it there.');
    expect(choice).not.toContain('<a ');
    expect(view({ ...done, is_undo: true })).toContain(t.undoNote);
  });

  it('not updated: the reason; nothing to press', () => {
    const failed = (code: string | null) => view({ status: 'failed', code, ...decided });
    expect(failed('validation_rule')).toContain('Not updated: A validation rule in the CRM refused it');
    expect(failed('not_listed')).toContain(t.codes.not_listed);
    expect(failed('record_missing')).toContain('The record is no longer in HubSpot.');
    expect(failed(null)).toContain('Not updated');
    expect(view({ status: 'changed_meanwhile', ...decided })).toContain('The value changed in HubSpot meanwhile. Nothing was written.');
    expect(buttons(failed('rejected'))).toEqual([]);
  });

  it('unclear: only an admin gets the link to Needs review', () => {
    expect(view({ status: 'unknown', ...decided })).toContain(t.unclear);
    expect(view({ status: 'unknown', ...decided })).not.toContain('tab=needs-review');
    expect(view({ status: 'unknown', ...decided }, { isAdmin: true })).toContain('href="/settings?tab=needs-review"');
  });
});

describe('the list and the line above the messages', () => {
  const state = (items: CrmProposalDto[]): CrmProposals => ({ items, busy: false, act: async () => null, reload: () => {}, wanted: false, show: () => {}, shown: () => {} });
  const list = (items: CrmProposalDto[]) => render(<CrmProposalList provider="hubspot" proposals={state(items)} isAdmin={false} recordUrl={null} />);

  it('shows the open ones and the newest three finished ones of this CRM', () => {
    const finished = Array.from({ length: 5 }, (_, i) => ({ ...ITEM, id: `d${i}`, field: `Done ${i}`, status: 'applied' as const, ...decided }));
    const html = list([ITEM, { ...ITEM, id: 'z', provider: 'zoho', field: 'Other CRM' }, ...finished]);
    expect(html.match(/<li /g)).toHaveLength(4);
    expect(html).toContain('Show all (6)');
    expect(html).not.toContain('Other CRM');
    expect(list([ITEM])).not.toContain('Show all');
    expect(list([])).toBe('');
  });

  it('counts only what waits for a decision', () => {
    const banner = (items: CrmProposalDto[]) => render(<CrmProposalBanner items={items} onReview={() => {}} />);
    expect(banner([ITEM])).toContain('The AI suggests 1 change in your CRM');
    expect(banner([ITEM, { ...ITEM, id: 'p2' }, { ...ITEM, id: 'p3', status: 'applied', ...decided }])).toContain('The AI suggests 2 changes in your CRM');
    expect(banner([{ ...ITEM, status: 'queued' }, { ...ITEM, status: 'unknown', ...decided }])).toBe('');
  });
});

describe('our API', () => {
  const answer = (status: number, body: unknown = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('reads the chat; switched off, not theirs or a viewer is nothing, an error is not', async () => {
    const send = answer(200, { proposals: [ITEM] });
    expect(await loadCrmProposals('c 1', send)).toEqual([ITEM]);
    expect(send).toHaveBeenCalledWith('/api/ai/crm-proposals?conversation=c%201', { cache: 'no-store' });
    expect(await loadCrmProposals('c1', answer(404))).toBe('none');
    expect(await loadCrmProposals('c1', answer(403))).toBe('none');
    expect(await loadCrmProposals('c1', answer(500))).toBeNull();
    expect(await loadCrmProposals('c1', vi.fn(async () => { throw new Error('offline'); }))).toBeNull();
  });

  it('sends the action and nothing else', async () => {
    const send = answer(200, { status: 'queued' });
    expect(await sendCrmProposal('p1', 'accept', send)).toBeNull();
    expect(send).toHaveBeenCalledWith('/api/ai/crm-proposals/p1', expect.objectContaining({ method: 'POST', body: '{"action":"accept"}' }));
    for (const code of ['decided', 'open', 'not_undoable', 'not_listed', 'reconnect_needed']) expect(await sendCrmProposal('p1', 'undo', answer(409, { code }))).toBe(code);
    expect(await sendCrmProposal('p1', 'dismiss', answer(429, { code: 'rate_limited' }))).toBe('failed');
  });
});
