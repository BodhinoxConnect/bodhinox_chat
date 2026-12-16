// v2.0-c the Call button, the request form, the contact panel, the chat line and the permissions page, from given states.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

const fetched = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch: fetched }));

import { MessageBubble } from '@/components/inbox/message-bubble';
import type { Message } from '@/types';
import { CallButton, CallButtonView } from './call-button';
import { CallPermissionLine } from './call-permission-line';
import { CallPermissionPanel, CallPermissionPanelView } from './call-permission-panel';
import { CallPermissionsListView } from './call-permissions-list';
import { askPermission, PermissionForm } from './permission-dialog';
import { reasonKey } from './permission-text';
import type { CallPermissionState } from './use-call-permission';

const m = messages.Calls;
const noop = () => {};
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>{node}</NextIntlClientProvider>);
const state = (over: Partial<CallPermissionState> = {}): CallPermissionState => ({
  enabled: true, status: 'none', is_permanent: false, expires_at: null, last_request_at: null, can_request: true, request_block: null, via: 'freeform',
  can_call: false, call_block: 'no_permission', call_back: false, number: { id: 'n', label: 'Sales' }, events: [], ...over,
});
const granted = state({ status: 'granted', can_call: true, call_block: null, can_request: false, request_block: 'already_granted', via: null });

afterEach(() => { vi.unstubAllEnvs(); fetched.mockReset(); });

describe('with the build switch off or on another channel', () => {
  it('renders nothing and asks for nothing', () => {
    const contact = { id: 'c', name: 'Asha', phone: null };
    for (const [flag, channel] of [['', 'whatsapp'], ['true', 'instagram']]) {
      vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
      vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_OUTBOUND_ENABLED', flag);
      expect(render(<><CallButton conversationId="x" channel={channel} contact={contact} /><CallPermissionPanel conversationId="x" channel={channel} /></>)).toBe('');
    }
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe('CallButtonView', () => {
  const button = (s: CallPermissionState, inCall = false) => render(<CallButtonView state={s} inCall={inCall} onCall={noop} onAsk={noop} />);
  it('calls, calls back, or says why not', () => {
    expect(button(granted)).toContain('aria-label="Call"');
    expect(button(granted)).not.toContain('disabled=""');
    expect(button({ ...granted, call_back: true })).toContain('aria-label="Call back"');
    for (const block of ['calling_off', 'contact_blocked', 'contact_opted_out', 'no_address'] as const) {
      const html = button(state({ call_block: block }));
      expect(html).toContain(m.permission.reasons[block]);
      expect(html).toContain('disabled=""');
    }
    expect(button(granted, true)).toContain('disabled=""');
    expect(button(granted, true)).toContain(m.outbound.inCall);
  });

  it('without permission it stays pressable, to ask first', () => {
    const html = button(state());
    expect(html).toContain(m.permission.reasons.no_permission);
    expect(html).not.toContain('disabled=""');
  });
});

describe('PermissionForm', () => {
  const form = (s: CallPermissionState, result: Parameters<typeof PermissionForm>[0]['result'] = null) =>
    render(<PermissionForm state={s} message="" onMessage={noop} busy={false} result={result} onSubmit={noop} />);
  it('says how the request goes out and the limits', () => {
    expect(form(state())).toContain('<textarea');
    expect(form(state())).toContain(m.permission.limits);
    expect(form(state({ via: 'template' }))).not.toContain('<textarea');
    expect(form(state({ via: 'template' }))).toContain('your approved template is sent');
  });
  it('cannot be sent when refused or already sent', () => {
    const limited = form(state({ can_request: false, request_block: 'limit_24h', via: null }));
    expect(limited).toContain(m.permission.reasons.limit_24h);
    expect(limited).toContain('disabled=""');
    const unclear = form(state(), 'uncertain');
    expect(unclear).toContain(m.permission.reasons.uncertain);
    expect(unclear).toContain('disabled=""');
    expect(form(state(), { code: 'something_new' })).toContain(m.permission.reasons.failed);
  });
  it('maps every answer, and posts once', async () => {
    const answer = async (status: number, body: unknown = {}) => {
      fetched.mockReset();
      fetched.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
      const out = await askPermission(fetched as never, 'conv', '  hi ');
      expect(fetched).toHaveBeenCalledTimes(1);
      return out;
    };
    expect(await answer(201)).toBe('sent');
    expect(JSON.parse(fetched.mock.calls[0][1].body)).toEqual({ conversation_id: 'conv', body: 'hi' });
    expect(await answer(202)).toBe('uncertain');
    expect(await answer(500)).toBe('uncertain');
    expect(await answer(409, { code: 'limit_7d' })).toEqual({ code: 'limit_7d' });
    fetched.mockReset();
    fetched.mockRejectedValueOnce(new Error('offline'));
    expect(await askPermission(fetched as never, 'conv', '')).toBe('uncertain');
    expect(reasonKey(undefined)).toBe('reasons.failed');
  });
});

describe('CallPermissionPanelView', () => {
  const panel = (s: CallPermissionState) => render(<CallPermissionPanelView state={s} checking={false} onAsk={noop} onCheck={noop} />);
  it('shows each status', () => {
    for (const status of ['none', 'pending', 'declined', 'expired'] as const) {
      expect(panel(state({ status }))).toContain(m.permission.chip[status]);
      expect(panel(state({ status }))).toContain(m.permission.ask);
    }
    expect(panel(granted)).toContain(m.permission.chip.granted);
    expect(panel(granted)).not.toContain(m.permission.ask);
    expect(panel({ ...granted, expires_at: '2027-02-17T10:00:00Z' })).toContain('Calls allowed until Feb 17, 2027');
  });
});

describe('in the chat', () => {
  const event = { id: 'e', kind: 'granted' as const, source: 'user_action' as const, at: '2027-02-10T10:00:00Z', is_permanent: true, expires_at: null };
  it('a reply is a centred line', () => {
    expect(render(<CallPermissionLine event={event} />)).toContain(m.permission.line.granted);
    expect(render(<CallPermissionLine event={{ ...event, kind: 'declined' }} />)).toContain(m.permission.line.declined);
    expect(render(<CallPermissionLine event={{ ...event, kind: 'declined', source: 'automatic' }} />)).toContain(m.permission.line.declinedAuto);
  });

  it('our request is a labelled message; other interactive messages are unchanged', () => {
    const message = (payload: unknown): Message => ({
      id: 'm1', conversation_id: 'c', sender_type: 'agent', content_type: 'interactive', content_text: 'May we call?', interactive_payload: payload,
      status: 'sent', created_at: '2027-02-10T10:00:00Z',
    }) as unknown as Message;
    const asked = render(<MessageBubble message={message({ kind: 'call_permission_request', via: 'freeform' })} />);
    expect(asked).toContain(m.permission.requestLabel);
    expect(asked).toContain('May we call?');
    expect(render(<MessageBubble message={message({ kind: 'buttons', body: 'Pick', buttons: [{ id: 'a', title: 'One' }] })} />)).not.toContain(m.permission.requestLabel);
  });
});

describe('CallPermissionsListView', () => {
  const list = (items: Parameters<typeof CallPermissionsListView>[0]['items'], failed = false) => render(
    <CallPermissionsListView
      status="" onStatus={noop} number="" onNumber={noop} numbers={[]} items={items} failed={failed} onRetry={noop} hasMore={false} loadingMore={false}
      onMore={noop} chatHref={(id) => `/chat/${id}`}
    />);
  it('lists contacts with their status and chat, and tells empty from failed', () => {
    const html = list([{
      id: 'p', status: 'pending', is_permanent: false, expires_at: null, last_request_at: '2027-02-10T10:00:00Z', updated_at: '2027-02-10T10:00:00Z',
      conversation_id: 'conv', contact: { id: 'c', name: 'Asha', phone: '+91 ••••• 1234' }, number: { id: 'n', label: 'Sales' },
    }]);
    for (const text of ['Asha', '+91 ••••• 1234', m.permission.chip.pending, 'Sales', 'href="/chat/conv"']) expect(html).toContain(text);
    expect(list([])).toContain(m.permission.list.empty);
    expect(list([], true)).toContain(m.permission.list.failed);
  });
});
