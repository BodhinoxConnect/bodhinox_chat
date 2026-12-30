// The CRM values the AI proposes in a chat (v3.4-e): every state as plain text with the right buttons, and what is asked of our own API.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original<typeof import('react')>()));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()), authFetch }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: { crm: true } }) }));

import type { CrmProposalDto } from '@/lib/ai/crm-proposal-decisions';
import { mount } from '@/test/hook-runner';
import { CrmProposalBanner, CrmProposalItem, CrmProposalList, loadCrmProposals, sendCrmProposal, useCrmProposals, type CrmProposals } from './crm-proposals';
import CrmSection from './crm-section';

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
  const state = (items: CrmProposalDto[]): CrmProposals => ({ chat: 'A', items, busy: false, act: async () => null, reload: () => {}, wanted: false, show: () => {}, shown: () => {} });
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

describe('the open chat over time', () => {
  /** An answer that comes when the test says so. */
  const held = () => {
    let give!: (value: Response) => void;
    return { promise: new Promise<Response>((resolve) => { give = resolve; }), give };
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const list = (...proposals: CrmProposalDto[]) => json({ proposals });
  const ids = (view: { result: () => CrmProposals }) => view.result().items.map((item) => item.id);
  const OTHER = { ...ITEM, id: 'b1', field: 'City' };
  const SENDING = { ...ITEM, status: 'queued' as const, ...decided };
  let chats: Record<string, () => Response>;
  let post: () => Promise<Response>;
  let looks: string[];
  const start = async () => {
    const open = { chat: 'A' };
    const view = mount(() => useCrmProposals(open.chat, true, undefined));
    await view.settle();
    return { ...view, async open(next: string) { open.chat = next; view.rerender(); await view.settle(); } };
  };
  const wait = async (view: { settle: () => Promise<void> }, ms: number) => { vi.advanceTimersByTime(ms); await view.settle(); };

  beforeEach(() => {
    authFetch.mockReset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    looks = [];
    chats = { A: () => list(ITEM), B: () => list(OTHER) };
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return post();
      const chat = url.split('conversation=')[1];
      looks.push(chat);
      return chats[chat]();
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('a decision that ends after another chat was opened leaves that chat as it is, also while it is still loading', async () => {
    const view = await start();
    let answer = held();
    post = () => answer.promise;
    const first = view.result().act('p1', 'accept');
    await view.open('B');
    answer.give(json({ status: 'queued' }));
    expect(await first).toBeNull();
    await view.settle();
    expect(ids(view)).toEqual(['b1']);
    expect(view.result().busy).toBe(false);

    await view.open('A');
    answer = held();
    const second = view.result().act('p1', 'dismiss');
    const slow = held();
    const usual = authFetch.getMockImplementation()!;
    authFetch.mockImplementation((url: string, init?: RequestInit) => (url.endsWith('=B') ? slow.promise : usual(url, init)));
    await view.open('B');
    answer.give(json({ status: 'dismissed' }));
    await second;
    slow.give(list(OTHER));
    await view.settle();
    expect(ids(view)).toEqual(['b1']);
  });

  it('back in the first chat its decision still loads the list again', async () => {
    const view = await start();
    const answer = held();
    post = () => answer.promise;
    const done = view.result().act('p1', 'accept');
    await view.open('B');
    await view.open('A');
    chats.A = () => list(SENDING);
    answer.give(json({ status: 'queued' }));
    await done;
    await view.settle();
    expect(view.result().items[0].status).toBe('queued');
  });

  it('looks again until nothing is being sent, once a minute after the first half minute, and then stops', async () => {
    chats.A = () => list(SENDING);
    const view = await start();
    for (const ms of [2000, 3000, 5000, 8000, 12000]) await wait(view, ms);
    expect(looks).toHaveLength(6);
    await wait(view, 59_000);
    expect(looks).toHaveLength(6);
    chats.A = () => list({ ...SENDING, status: 'applied' });
    await wait(view, 1000);
    expect(view.result().items[0].status).toBe('applied');
    await wait(view, 600_000);
    expect(looks).toHaveLength(7);
  });

  it('gives up on a server that does not answer, and never asks for a chat that is not open', async () => {
    chats.A = () => json({}, 500);
    const view = await start();
    for (let i = 0; i < 20; i++) await wait(view, 60_000);
    expect(looks).toHaveLength(6);
    chats.A = () => list(SENDING);
    await view.open('B');
    await view.open('A');
    await view.open('B');
    looks = [];
    await wait(view, 600_000);
    expect(looks).toEqual([]);
  });

  it('does not say that it failed when only the answer was lost', async () => {
    const view = await start();
    post = async () => { throw new Error('offline'); };
    expect(await view.result().act('p1', 'accept')).toBe('failed');
    chats.A = () => list(SENDING);
    expect(await view.result().act('p1', 'accept')).toBeNull();
    chats.A = () => list({ ...ITEM, status: 'applied', undo: 'available', ...decided });
    expect(await view.result().act('p1', 'undo')).toBe('failed');
    chats.A = () => list({ ...ITEM, status: 'applied', undo: null, ...decided });
    expect(await view.result().act('p1', 'undo')).toBeNull();
    chats.A = () => json({}, 404);
    expect(await view.result().act('p1', 'dismiss')).toBe('failed');
    await view.settle();
    expect(ids(view)).toEqual([]);
  });

  it('sends one of two quick clicks', async () => {
    const view = await start();
    const answer = held();
    post = () => answer.promise;
    const { act } = view.result();
    const first = act('p1', 'accept');
    expect(await act('p1', 'accept')).toBeUndefined();
    answer.give(json({ status: 'queued' }));
    expect(await first).toBeNull();
    expect(authFetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('two chats of one customer: the list starts anew, so no message of the first stays', () => {
    authFetch.mockImplementation(async () => json({ records: [] }));
    const proposals = { chat: 'A', items: [ITEM], busy: false, act: async () => null, reload: () => {}, wanted: false, show: () => {}, shown: () => {} } as CrmProposals;
    const view = mount(() => CrmSection({ contactId: 'c1', variant: 'panel', proposals: { ...proposals } }));
    const keyOf = (node: unknown): string | null | undefined => {
      if (Array.isArray(node)) return node.map(keyOf).find((key) => key !== undefined);
      if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return undefined;
      return node.type === CrmProposalList ? node.key : keyOf(node.props.children);
    };
    expect(keyOf(view.result())).toBe('A');
    proposals.chat = 'B';
    view.rerender();
    expect(keyOf(view.result())).toBe('B');
    view.unmount();
  });
});
