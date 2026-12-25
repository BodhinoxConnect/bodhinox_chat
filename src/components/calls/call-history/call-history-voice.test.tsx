// ca1-e: AI calls in the call history: when they are asked for and shown, the filters of each kind, and that a workspace without
// them sees the page as it was (call-history.test.tsx is unchanged).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ channels: {} as object, role: 'owner' }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn(), ConfirmDialog: () => null }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ refresh: vi.fn(), ...h.channels }) }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a', accountRole: h.role }) }));
vi.mock('@/components/settings/numbers/use-whatsapp-numbers', () => ({ useWhatsAppNumbers: () => ({ numbers: [] }), numberLabel: () => '' }));
vi.mock('@/components/appointments/shared', () => ({ useMembers: () => [], memberLabel: () => '' }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import type { CallListItem } from '@/lib/calls/call-list';
import type { VoiceCallListItem } from '@/lib/voice/call-list';
import en from '../../../../messages/en.json';
import { callsQuery, changeFilters, NO_FILTERS, voiceCallsShown, type CallFilters } from './call-api';
import CallHistoryPage from '@/app/(dashboard)/inbox/calls/page';
import { CallHistory, CallHistoryView } from './call-history';
import { ConversationList } from '@/components/inbox/conversation-list';

const t = en.Calls.history;
const whatsappCall: CallListItem = {
  id: 'wa', direction: 'inbound', status: 'missed', started_at: '2027-01-01T10:00:00.000Z', accepted_at: null, ended_at: null, duration_seconds: null, ring_seconds: 20,
  returned: false, conversation_id: 'conv-1', contact: { id: 'c', name: 'Asha', phone: null }, number: { id: 'n', label: 'Sales line' }, answered_by: null,
};
const voiceCall: VoiceCallListItem = {
  kind: 'voice', id: 'ai', channel: 'pstn', direction: 'inbound', status: 'completed', started_at: '2027-01-01T09:00:00.000Z', answered_at: '2027-01-01T09:00:02.000Z',
  ended_at: '2027-01-01T09:01:00.000Z', duration_seconds: 58, returned: null, contact: { id: 'd', name: 'Ravi', phone: null }, remote_phone: null,
  line: { id: 'l', label: 'Front desk' }, agent: null, confirmation: 'confirmed', started_by: null, recording: 'none',
};
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={(e) => { throw e; }}>{node}</NextIntlClientProvider>);
const two = [{ id: '1', label: 'One' }, { id: '2', label: 'Two' }];
const view = (props: Partial<React.ComponentProps<typeof CallHistoryView>> = {}) => render(
  <CallHistoryView filters={NO_FILTERS} onFilters={() => {}} numbers={two} members={two} lines={two} calls={[whatsappCall, voiceCall]} failed={false} onRetry={() => {}}
    hasMore={false} loadingMore={false} onMore={() => {}} onExport={() => {}} exporting={false} chatHref={(id) => `/inbox?c=${id}`} voice {...props} />);
const has = (html: string, label: string) => html.includes(`aria-label="${label}"`);

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
  vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_OUTBOUND_ENABLED', 'true');
  h.channels = { data: { enabled: [], channels: {}, voice: { available: true } }, loading: false, error: false };
  h.role = 'owner';
});
afterEach(() => vi.unstubAllEnvs());

describe('whether a workspace sees AI calls', () => {
  it('needs the build switch and the voice key; unknown is no', () => {
    expect(voiceCallsShown({ voice: { available: true } })).toBe(true);
    // After a downgrade old calls stay readable.
    expect(voiceCallsShown({ voice: { available: false } })).toBe(true);
    for (const state of [null, undefined, {}]) expect(voiceCallsShown(state)).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', '');
    expect(voiceCallsShown({ voice: { available: true } })).toBe(false);
  });

  it('asks the server for them only then', () => {
    const filters: CallFilters = { ...NO_FILTERS, source: 'voice', line: 'l1' };
    expect(callsQuery(filters, 'UTC')).toBe('tab=all');
    expect(callsQuery(filters, 'UTC', true)).toBe('tab=all&include=voice&source=voice&line_id=l1');
    expect(callsQuery({ ...NO_FILTERS, source: 'all' }, 'UTC', true)).toBe('tab=all&include=voice');
  });

  it('drops the filters of the other kind of call', () => {
    const now: CallFilters = { ...NO_FILTERS, number: 'n', agent: 'u' };
    expect(changeFilters(now, { source: 'voice' })).toMatchObject({ number: '', agent: '', source: 'voice' });
    expect(changeFilters(now, { line: 'l' })).toMatchObject({ number: '', agent: '', line: 'l' });
    expect(changeFilters({ ...NO_FILTERS, line: 'l' }, { number: 'n' })).toMatchObject({ number: 'n', line: '' });
    expect(changeFilters({ ...NO_FILTERS, line: 'l' }, { source: 'whatsapp' })).toMatchObject({ line: '' });
    expect(changeFilters(now, { tab: 'missed', from: '2027-01-01' })).toMatchObject({ number: 'n', agent: 'u', tab: 'missed' });
  });
});

describe('the combined list', () => {
  it('shows both kinds, each with its own link', () => {
    const html = view();
    for (const text of ['Asha', 'Ravi', 'href="/inbox?c=conv-1"', 'href="/inbox/calls/ai/ai"', t.exportHint]) expect(html).toContain(text);
    expect(html.indexOf('Asha')).toBeLessThan(html.indexOf('Ravi'));
  });

  it('offers the filters that fit the chosen source', () => {
    const shown = (html: string) => [t.source, t.number, t.answeredBy, t.line].map((label) => has(html, label));
    expect(shown(view())).toEqual([true, true, true, true]);
    expect(shown(view({ filters: { ...NO_FILTERS, source: 'voice' } }))).toEqual([true, false, false, true]);
    expect(shown(view({ filters: { ...NO_FILTERS, source: 'whatsapp' } }))).toEqual([true, true, true, false]);
    expect(shown(view({ voice: false, calls: [whatsappCall] }))).toEqual([false, true, true, false]);
    expect(shown(view({ whatsapp: false, calls: [voiceCall] }))).toEqual([false, false, false, true]);
  });

  it('hides the export while the list holds no WhatsApp calls, and permissions without WhatsApp calling', () => {
    expect(view()).toContain('data-calls-export');
    expect(view()).toContain('data-call-permissions-link');
    for (const filters of [{ ...NO_FILTERS, source: 'voice' as const }, { ...NO_FILTERS, line: '1' }]) expect(view({ filters })).not.toContain('data-calls-export');
    const voiceOnly = view({ whatsapp: false, calls: [voiceCall] });
    expect(voiceOnly).not.toContain('data-calls-export');
    expect(voiceOnly).not.toContain('data-call-permissions-link');
    expect(view({ voice: false })).not.toContain(t.exportHint);
  });

  it('tells a member who is no admin why the list may be empty', () => {
    expect(view({ calls: [], adminsSeeMore: true })).toContain(t.emptyAdminsOnly);
    expect(view({ calls: [] })).not.toContain(t.emptyAdminsOnly);
    expect(view({ calls: [], adminsSeeMore: true, filters: { ...NO_FILTERS, source: 'whatsapp' } })).not.toContain(t.emptyAdminsOnly);
  });
});

describe('the first column on a phone', () => {
  it('is narrower only where AI calls are in the list, so a WhatsApp recording keeps its room elsewhere', () => {
    const first = (html: string) => /<td[^>]*class="([^"]*)"/.exec(html)![1];
    expect(first(view({ voice: false, calls: [whatsappCall] }))).toContain('max-w-60 sm:max-w-80');
    expect(first(view({ calls: [whatsappCall] }))).toContain('max-w-42 sm:max-w-80');
  });
});

describe('the page', () => {
  const page = (whatsapp = true) => render(<CallHistory whatsapp={whatsapp} />);
  it('has the source filter with the voice key, and not without it or while it is unknown', () => {
    expect(has(page(), t.source)).toBe(true);
    for (const channels of [{ data: { enabled: [], channels: {} }, loading: false }, { data: null, loading: true }, { data: null, loading: false, error: true }]) {
      h.channels = channels;
      expect(has(page(), t.source)).toBe(false);
    }
  });

  it('shows AI calls only while WhatsApp calling is off, and is not found without either', () => {
    expect(page(false)).toContain('data-calls-loading');
    expect(page(false)).not.toContain('data-calls-export');
    h.channels = { data: { enabled: [], channels: {} }, loading: false };
    expect(() => page(false)).toThrow('NOT_FOUND');
    // Not known yet: neither the list nor "not found".
    h.channels = { data: null, loading: true };
    expect(page(false)).toContain('data-calls-loading');
    h.channels = { data: null, loading: false, error: true };
    expect(page(false)).toContain(en.UiPrimitives.retry);
  });

  it('follows the server switch of WhatsApp calling, as GET /api/calls does, not the build switch', () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', '');
    h.channels = { data: { enabled: ['whatsapp'], channels: {} }, loading: false };
    expect(render(CallHistoryPage())).toContain('data-calls-export');
  });

  it('is the WhatsApp list as before while the build switch is off, whatever the channel state', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', '');
    const html = page();
    expect(html).toContain('data-calls-export');
    expect(has(html, t.source)).toBe(false);
    expect(html).not.toContain(t.exportHint);
  });
});

describe('the phone icon above the conversation list', () => {
  const icon = (channel: 'all' | 'whatsapp' | 'instagram' = 'all') => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ConversationList activeConversationId={null} onSelect={() => {}} conversations={[]} onConversationsLoaded={() => {}} onConversationsAppended={() => {}} onConversationsChanged={() => {}} channel={channel} />
    </NextIntlClientProvider>).includes('data-calls-link');

  it('shows with WhatsApp calling or AI calls, and with neither it does not', () => {
    expect(icon()).toBe(true);
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', '');
    expect(icon()).toBe(true);
    expect(icon('instagram')).toBe(false);
    for (const channels of [{ data: { enabled: [], channels: {} }, loading: false }, { data: null, loading: true }]) {
      h.channels = channels;
      expect(icon()).toBe(false);
    }
    h.channels = { data: { enabled: [], channels: {}, voice: { available: true } }, loading: false };
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', '');
    expect(icon()).toBe(false);
  });
});
