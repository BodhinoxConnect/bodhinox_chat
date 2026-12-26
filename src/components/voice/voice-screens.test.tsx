// ca2-e: AI phone calls in a chat, in the contact timeline and in the contact panel, and the numbers on the Calling agent page.
// There is no DOM here: a component is rendered again with its own state after its effects ran, until nothing changes.
import fs from 'node:fs';
import React, { type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  on: false, at: 0, state: [] as unknown[], changed: false, effects: [] as { run: () => unknown; deps?: unknown[] }[], ran: [] as { deps?: unknown[]; stop?: unknown }[], callbacks: [] as { fn: unknown; deps: unknown[] }[], callbackAt: 0,
  fetch: vi.fn(), channels: {} as object, role: 'owner', closed: false, announced: [] as string[], view: null as null | Record<string, unknown>,
}));
vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>();
  return {
    ...real,
    useState: (initial: unknown) => {
      if (!h.on) return real.useState(initial);
      const at = h.at++;
      if (!(at in h.state)) h.state[at] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      return [h.state[at], (next: unknown) => {
        const value = typeof next === 'function' ? (next as (old: unknown) => unknown)(h.state[at]) : next;
        if (!Object.is(value, h.state[at])) { h.state[at] = value; h.changed = true; }
      }];
    },
    useRef: (initial: unknown) => {
      if (!h.on) return real.useRef(initial);
      const at = h.at++;
      return (h.state[at] ??= { current: initial });
    },
    useCallback: (fn: () => unknown, deps: unknown[]) => {
      if (!h.on) return real.useCallback(fn, deps);
      const at = h.callbackAt++, before = h.callbacks[at];
      if (before?.deps.every((dep, i) => Object.is(dep, deps[i]))) return before.fn;
      h.callbacks[at] = { fn, deps };
      return fn;
    },
    useEffect: (run: () => unknown, deps?: unknown[]) => { if (h.on) h.effects.push({ run, deps }); },
  };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams(), notFound: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.fetch }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.channels }) }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' }, canSendMessages: true, accountRole: h.role, accountId: 'a1' }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.role !== 'viewer' }));
vi.mock('@/hooks/use-area', async (original) => ({ ...await original<object>(), useAreaAccess: () => ({ isOpen: () => !h.closed }) }));
vi.mock('@/lib/inbox/panel-reload', async (original) => ({ ...await original<object>(), announceContactRecordsChanged: (id: string) => { h.announced.push(id); } }));
vi.mock('@/components/inbox/message-composer', () => ({ MessageComposer: () => null, CHAT_MEDIA_BUCKET: 'chat-media' }));

import en from '../../../messages/en.json';
import { ContactTimeline } from '@/components/contacts/contact-timeline';
import { buildTimeline, MessageThread } from '@/components/inbox/message-thread';
import { WebhooksSettings } from '@/components/settings/webhooks-settings';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import type { VoiceCallListItem } from '@/lib/voice/call-list';
import type { CapturedField } from '@/lib/voice/captures';
import type { Contact, Conversation } from '@/types';
import { FromCalls, FromCallsView } from './from-calls';
import { VoiceCallLine } from './voice-call-line';
import { VoiceStats, VoiceStatsView } from './voice-stats';

const call = (over: Partial<VoiceCallListItem> = {}): VoiceCallListItem => ({
  kind: 'voice', id: 'v1', channel: 'pstn', direction: 'inbound', status: 'completed', started_at: '2027-01-01T10:00:00.000Z', answered_at: '2027-01-01T10:00:02.000Z',
  ended_at: '2027-01-01T10:01:52.000Z', duration_seconds: 110, returned: null, contact: { id: 'k', name: 'Asha', phone: null }, remote_phone: null,
  line: { id: 'l', label: 'Front desk' }, agent: null, confirmation: 'confirmed', started_by: null, recording: 'ready', ...over,
});
const heard = (over: Partial<CapturedField> = {}): CapturedField => ({
  id: 'f1', call_id: 'v1', field: 'city', label: null, type: 'text', value: 'Pune', current_value: null, old_value: null, confidence: 0.9, turns: [3],
  quote: 'I live in Pune', state: 'proposed', reason: 'auto_off', contact: { id: 'k', name: 'Asha' }, decided_by: null, decided_at: null,
  created_at: '2027-01-01T10:00:00.000Z', can_approve: true, can_undo: false, open: true, ...over,
});
const wrap = (node: ReactNode, locale = 'en', messages: object = en) => (
  <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC" now={new Date('2027-01-02T00:00:00Z')} onError={(error) => { throw error; }}>{node}</NextIntlClientProvider>);
const render = (node: ReactNode, locale?: string, messages?: object) => renderToStaticMarkup(wrap(node, locale, messages));

/** Renders, runs the effects whose dependencies changed, waits, and renders again while something changed (at most `rounds` times). */
async function settle(node: ReactNode, rounds = 20): Promise<string> {
  h.on = true;
  try {
    for (let round = 1; ; round++) {
      Object.assign(h, { at: 0, callbackAt: 0, effects: [], changed: false });
      const html = render(node);
      h.effects.forEach(({ run, deps }, i) => {
        const before = h.ran[i];
        if (before && deps && before.deps?.length === deps.length && deps.every((dep, j) => Object.is(dep, before.deps![j]))) return;
        if (typeof before?.stop === 'function') before.stop();
        h.ran[i] = { deps, stop: run() };
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!h.changed || round >= rounds) return html;
    }
  } finally {
    h.on = false;
  }
}
const answers = (routes: Record<string, () => unknown>) => h.fetch.mockImplementation(async (url: string) => {
  const found = Object.entries(routes).find(([start]) => url.startsWith(start))?.[1]();
  return found === undefined ? new Response('{}', { status: 404 }) : typeof found === 'number' ? new Response('{}', { status: found }) : Response.json(found);
});
const urls = () => h.fetch.mock.calls.map(([url]) => url as string);

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
  vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
  h.fetch.mockReset();
  Object.assign(h, { state: [], ran: [], callbacks: [], announced: [], channels: { voice: { available: true } }, role: 'owner', closed: false });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('the chat', () => {
  /** Every request the open chat starts with. */
  async function requests(channel = 'whatsapp') {
    h.fetch.mockReset();
    h.fetch.mockImplementation(async () => Response.json({}));
    const noop = () => {};
    Object.assign(h, { on: true, at: 0, callbackAt: 0, state: [], callbacks: [], effects: [] });
    renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={() => {}}><ConfirmProvider><MessageThread
      conversation={{ id: 'c1', contact_id: 'k', status: 'open', channel, unread_count: 0 } as unknown as Conversation}
      contact={{ id: 'k', name: 'Asha', phone: '919876543210' } as unknown as Contact} messages={[]} features={null}
      onMessagesLoaded={noop} onNewMessage={noop} onUpdateMessage={noop} onStatusChange={noop} onAssignChange={noop} /></ConfirmProvider></NextIntlClientProvider>);
    h.on = false;
    // Effects of other parts that need a browser stop on their own; only what is asked for matters here.
    for (const { run } of h.effects) try { run(); } catch { /* no DOM */ }
    await new Promise((resolve) => setTimeout(resolve, 0));
    return urls();
  }
  it('sends no new request while AI calling is off, and one with it, also while WhatsApp calling is off', async () => {
    const calls = (list: string[]) => list.filter((url) => url.startsWith('/api/calls?'));
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    h.channels = {};
    const off = await requests();
    expect(off.length).toBeGreaterThan(0);
    expect(off.filter((url) => /voice|\/api\/calls\?/.test(url))).toEqual([]);
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    expect(calls(await requests())).toEqual(['/api/calls?conversation_id=c1&limit=100']);
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    h.channels = { voice: { available: true } };
    const PHONE = '/api/calls?conversation_id=c1&limit=100&include=voice&source=voice';
    expect(calls(await requests())).toEqual([PHONE]);
    // With both kinds each has its own 100 rows, and the WhatsApp request is the one it always was.
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    expect(calls(await requests())).toEqual(['/api/calls?conversation_id=c1&limit=100', PHONE]);
    // A phone call belongs to a WhatsApp chat only.
    expect(calls(await requests('instagram'))).toEqual([]);
  });

  it('shows a call as a card with words for its direction and result, and a link', () => {
    const html = render(<VoiceCallLine call={call()} />);
    for (const text of ['>AI<', 'Incoming phone call · Answered · 1 min 50 s', '10:00', 'href="/inbox/calls/ai/v1"', 'Open call']) expect(html).toContain(text);
    const missed = render(<VoiceCallLine call={call({ status: 'missed', answered_at: null, duration_seconds: null, returned: false })} />);
    expect(missed).toContain('Incoming phone call · Missed · ');
    expect(render(<VoiceCallLine call={call({ direction: 'outbound' })} />)).toContain('Outgoing phone call');
  });

  it('puts the call among the messages by its time', () => {
    const message = (id: string, created_at: string) => ({ id, created_at }) as Parameters<typeof buildTimeline>[0][number];
    const items = buildTimeline([message('m1', '2027-01-01T09:00:00Z'), message('m2', '2027-01-01T11:00:00Z')], [], false, [], [call()]);
    expect(items.map((item) => item.kind)).toEqual(['message', 'call', 'message']);
  });
});

describe('the contact timeline', () => {
  const event = { id: 'e1', type: 'form.submitted', occurred_at: '2027-01-01T12:00:00.000Z', data: {} };
  it('shows AI calls by their time with a link, and nothing new without the key', async () => {
    answers({ '/api/contacts/k/timeline': () => ({ events: [event], calls: [], voice_calls: [call()], next_cursor: null }) });
    const html = await settle(<ContactTimeline contactId="k" />);
    expect(html).toContain('Incoming phone call · Answered · 1 min 50 s');
    expect(html).toContain('href="/inbox/calls/ai/v1"');
    expect(html.indexOf('form')).toBeLessThan(html.indexOf('Incoming phone call'));
    Object.assign(h, { state: [], ran: [] });
    answers({ '/api/contacts/k/timeline': () => ({ events: [event], next_cursor: null }) });
    expect(await settle(<ContactTimeline contactId="k" />)).not.toContain('data-call-line');
  });
});

describe('"From calls" in the contact panel', () => {
  const onDecided = vi.fn();
  const section = (refreshToken: number) => <FromCalls contactId="k" refreshToken={refreshToken} summaryClassName="s" onDecided={onDecided} />;
  const node = section(0);
  const COUNT = '/api/voice/captures?contact_id=k&count=1', LIST = '/api/voice/captures?page=0&contact_id=k';
  const page = (items: CapturedField[], total = items.length) => ({ items, total, page: 0, page_size: 25 });
  /** The state of the section: open, what is known, the problem. */
  const press = (at: number, value: unknown) => { h.state[at] = value; };

  it('asks nothing without AI calls, for a viewer, or for a role without contacts', async () => {
    for (const over of [{ channels: {} }, { channels: null }, { role: 'viewer' }, { closed: true }]) {
      Object.assign(h, { state: [], ran: [], channels: { voice: { available: true } }, role: 'owner', closed: false }, over);
      expect(await settle(node)).toBe('');
    }
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', '');
    Object.assign(h, { state: [], ran: [], channels: { voice: { available: true } }, role: 'owner', closed: false });
    expect(await settle(node)).toBe('');
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('is not there when nothing waits, or the member or workspace may not see it', async () => {
    for (const answer of [{ total: 0 }, 403, 404, 500]) {
      Object.assign(h, { state: [], ran: [] });
      answers({ [COUNT]: () => answer });
      expect(await settle(node)).toBe('');
    }
    expect(new Set(urls())).toEqual(new Set([COUNT]));
  });

  it('shows the number alone, and loads the values once, when it is opened', async () => {
    answers({ [COUNT]: () => ({ total: 1 }), [LIST]: () => page([heard()]) });
    const closed = await settle(node);
    expect(closed).toContain('From calls');
    expect(closed).toContain('Waiting: 1');
    expect(closed).not.toContain('Pune');
    expect(urls()).toEqual([COUNT]);
    press(0, true);
    const open = await settle(node);
    for (const text of ['Pune', 'I live in Pune', 'data-capture-action="approve"', 'href="/inbox/calls/ai/v1"']) expect(open).toContain(text);
    press(0, false);
    await settle(node);
    press(0, true);
    await settle(node);
    expect(urls()).toEqual([COUNT, LIST]);
  });

  it('reads the open list again on every refresh, also when the number is the same, and only the number while it is closed', async () => {
    let items = [heard()];
    answers({ [COUNT]: () => ({ total: items.length }), [LIST]: () => page(items) });
    await settle(node);
    press(0, true);
    await settle(node);
    items = [heard({ id: 'f2', value: 'Nagpur' })];
    const html = await settle(section(1));
    expect(html).toContain('Nagpur');
    expect(html).not.toContain('data-captured-field="f1"');
    expect(urls()).toEqual([COUNT, LIST, LIST]);
    press(0, false);
    await settle(section(2));
    expect(urls().slice(3)).toEqual([COUNT]);
    press(0, true);
    await settle(section(2));
    expect(urls().slice(4)).toEqual([LIST]);
  });

  it('keeps a decision made while the list is read again, and shows what that read found', async () => {
    let finish: (response: Response) => void = () => {};
    answers({ [COUNT]: () => ({ total: 1 }), [LIST]: () => page([heard()]) });
    await settle(node);
    press(0, true);
    await settle(node);
    h.fetch.mockImplementation(() => new Promise<Response>((resolve) => { finish = resolve; }));
    await settle(section(1));
    changeHandler(section(1))(heard({ state: 'approved', open: false, can_approve: false, can_undo: true }));
    await settle(section(1));
    finish(Response.json(page([heard(), heard({ id: 'f2', value: 'Nagpur' })])));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const html = await settle(section(1));
    for (const text of ['Nagpur', 'data-capture-action="undo"', 'Waiting: 1']) expect(html).toContain(text);
    expect(urls()).toEqual([COUNT, LIST, LIST]);
  });

  it('says that nothing waits when the open list comes back empty, and reads again after a failure', async () => {
    let list: unknown = page([]);
    answers({ [COUNT]: () => ({ total: 1 }), [LIST]: () => list });
    await settle(node);
    press(0, true);
    const html = await settle(node);
    expect(html).toContain(en.Voice.capture.nothing);
    expect(html).not.toContain('data-captured-fields');
    list = 500;
    expect(await settle(section(1))).toContain(en.Voice.capture.failed);
    list = page([heard()]);
    const again = await settle(section(2));
    expect(again).toContain('Pune');
    expect(again).not.toContain(en.Voice.capture.failed);
  });

  it('keeps a decided row with its Undo, counts it out, and tells the rest of the panel once', async () => {
    answers({ [COUNT]: () => ({ total: 1 }), [LIST]: () => page([heard()]) });
    await settle(node);
    press(0, true);
    await settle(node);
    const onChange = changeHandler(node);
    onChange(heard({ current_value: 'Delhi' }));
    expect(h.announced).toEqual([]);
    expect(onDecided).not.toHaveBeenCalled();
    onChange(heard({ state: 'approved', open: false, can_approve: false, can_undo: true }));
    expect(h.announced).toEqual(['k']);
    expect(onDecided).toHaveBeenCalledTimes(1);
    const html = await settle(node);
    expect(html).toContain('data-capture-action="undo"');
    expect(html).not.toContain('data-from-calls-count');
    expect(urls()).toEqual([COUNT, LIST]);
  });

  const view = (props: Partial<React.ComponentProps<typeof FromCallsView>>) =>
    render(<FromCallsView waiting={1} shown={null} problem={null} summaryClassName="s" onOpen={() => {}} onRetry={() => {}} onChange={() => {}} {...props} />);
  it('links to the full list for the rest, and offers another try after a failed read', () => {
    const rows = Array.from({ length: 25 }, (_, i) => heard({ id: `f${i}` }));
    expect(view({ waiting: 26, shown: { items: rows, total: 26, pageSize: 25 } })).toContain('href="/calling-agent/captures"');
    expect(view({ waiting: 25, shown: { items: rows, total: 25, pageSize: 25 } })).not.toContain('href="/calling-agent/captures"');
    const failed = view({ problem: 'failed' });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('Retry');
    expect(view({ problem: 'forbidden' })).toBe('');
  });
});

/** The onChange that the section gives its rows now: its component is called with the state of the last render. */
function changeHandler(node: ReactElement): (field: CapturedField) => void {
  const inner = (FromCalls as (props: unknown) => ReactElement<Record<string, unknown>>)(node.props);
  h.on = true;
  h.at = 0;
  const shown = (inner.type as (props: unknown) => ReactElement<{ onChange: (field: CapturedField) => void }>)(inner.props);
  h.on = false;
  return shown.props.onChange;
}

describe('the numbers of the last 30 days', () => {
  const stats = { calls: 12, answered: 8, missed: 3, returned: 2, talk_seconds: 3720 };
  const view = (props: Partial<React.ComponentProps<typeof VoiceStatsView>>) => render(<VoiceStatsView stats={stats} isAdmin onRetry={() => {}} {...props} />);
  const numbers = (html: string) => [...html.matchAll(/<dt[^>]*>([^<]+)<\/dt><dd[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]);

  it('shows five numbers with their names', () => {
    expect(numbers(view({}))).toEqual([['Calls', '12'], ['Answered', '8'], ['Missed', '3'], ['Called back', '2'], ['Talk time', '1 h 2 min']]);
    expect(view({})).not.toContain(en.Calls.history.emptyAdminsOnly);
  });

  it('says so without calls, and tells an agent that some calls are for admins only', () => {
    const none = { calls: 0, answered: 0, missed: 0, returned: 0, talk_seconds: 0 };
    expect(view({ stats: none })).toContain(en.Voice.stats.none);
    expect(view({ stats: none })).not.toContain('<dl');
    expect(view({ stats: none, isAdmin: false })).toContain(en.Calls.history.emptyAdminsOnly);
  });

  it('loads them, hides itself without the permission, and offers another try', async () => {
    answers({ '/api/voice/stats': () => stats });
    expect(numbers(await settle(<VoiceStats isAdmin />))).toHaveLength(5);
    for (const [status, shown] of [[403, ''], [404, ''], [500, en.Voice.stats.failed]] as const) {
      Object.assign(h, { state: [], ran: [] });
      answers({ '/api/voice/stats': () => status });
      const html = await settle(<VoiceStats isAdmin />);
      if (shown) expect(html).toContain(shown);
      else expect(html).toBe('');
    }
  });
});

it('an endpoint that already has an event of AI phone calls still shows it while they are off', async () => {
  h.channels = { channels: { instagram: { enabled: false } } };
  answers({ '/api/account/webhooks': () => ({ webhooks: [{ id: 'w1', url: 'https://example.com/hook', events: ['voice_call.missed'], channels: ['whatsapp'], is_active: true,
    created_at: '2027-01-01T10:00:00.000Z', last_delivery_at: null, failure_count: 0, disabled_at: null, disabled_reason: null }] }) });
  expect(await settle(<WebhooksSettings />, 3)).toContain('title="voice_call.missed"');
});

it('every part renders in every language', () => {
  for (const file of fs.readdirSync('messages')) {
    const messages = JSON.parse(fs.readFileSync(`messages/${file}`, 'utf8')) as typeof en, locale = file.slice(0, 2);
    // Calls.line is English in some languages; the app fills those in, and so does this.
    const filled = { ...messages, Calls: en.Calls, UiPrimitives: en.UiPrimitives };
    expect(render(<VoiceCallLine call={call()} />, locale, filled)).toContain(messages.Voice.calls.incoming);
    expect(render(<VoiceStatsView stats="failed" isAdmin onRetry={() => {}} />, locale, filled)).toContain(messages.Voice.stats.failed);
    expect(render(<FromCallsView waiting={1} shown={{ items: [heard()], total: 2, pageSize: 25 }} problem={null} summaryClassName="s" onOpen={() => {}} onRetry={() => {}}
      onChange={() => {}} />, locale, filled)).toContain(messages.Voice.fromCalls.all);
    for (const text of [messages.Voice.changed.text, messages.Voice.changed.load, messages.Inbox.chatDelete.callsStay, messages.Crm.card.logAllCalls, messages.Crm.card.logAllCallsText,
      messages.Crm.card.allCallLinksText]) expect(text).toBeTruthy();
  }
}, 30_000);
