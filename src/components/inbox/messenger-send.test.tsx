// v2.3-f: what leaves for a Messenger chat and what a refusal does to the text, the file and the reply box. No DOM: the thread and
// the preview run as functions (src/test/hook-runner.ts) and what they drew is read (src/test/drawn.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn(), error: vi.fn(), warning: vi.fn(), remove: vi.fn(), channels: {} as unknown, pages: [] as unknown[] }));
vi.mock('react', async (original) => ({ ...(await import('@/test/hook-runner')).withRunner(await original()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(), useContext: (context: { _currentValue: unknown }) => context._currentValue, useId: () => 'id', useLayoutEffect: () => {}, useImperativeHandle: () => {} }));
vi.mock('next-intl', () => {
  const t = Object.assign((key: string, values?: { reason?: string }) => (values?.reason ? `${key}: ${values.reason}` : key), { rich: (key: string) => key, has: () => true });
  return { useTranslations: () => t, useLocale: () => 'en' };
});
vi.mock('@/lib/format/use-formatter', () => ({ useFormatter: () => ({ dateTime: () => '', number: String, relativeTime: () => '' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/inbox', useSearchParams: () => new URLSearchParams() }));
vi.mock('sonner', () => ({ toast: { error: h.error, warning: h.warning, success: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' }, canSendMessages: true, accountRole: 'agent', accountId: 'a1', account: { id: 'a1' }, profile: null }) }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => h.channels }));
vi.mock('@/hooks/use-presence', () => ({ usePresence: () => ({ getPresence: () => 'offline', getRow: () => undefined, now: 0 }) }));
vi.mock('@/hooks/use-session-clock', () => ({ useSessionClock: () => Date.now() }));
vi.mock('@/hooks/use-workspace-time', () => ({ useWorkspaceTime: () => ({ timeZone: 'UTC', formatWith: () => '' }) }));
vi.mock('@/hooks/use-customer-name', () => ({ useCustomerName: () => ({ data: null, reload: vi.fn() }) }));
vi.mock('@/components/messenger/use-messenger-pages', () => ({ useMessengerPages: () => h.pages }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn(), ConfirmDialog: () => null }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));
vi.mock('@/lib/storage/upload-media', async (original) => ({ ...(await original<object>()), deleteAccountMedia: h.remove }));
vi.mock('@/lib/inbox/message-history', async (original) => ({ ...(await original<object>()), loadMessagePage: async () => ({ data: [] }) }));
// Reads that never answer: nothing here is about them.
vi.mock('@/lib/data/client', () => { const db: unknown = new Proxy(() => db, { get: () => db }); return { createClient: () => db }; });

import type { Conversation } from '@/types';
import { elements, find, type Drawn } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { ChatPreview } from './chat-preview';
import { MessageComposer } from './message-composer';
import { MessageThread } from './message-thread';

type ComposerProps = React.ComponentProps<typeof MessageComposer>;
const UUID = /^[0-9a-f-]{36}$/;
const chat = (id = 'c1', channel = 'messenger') => ({ id, contact_id: 'p1', status: 'open', channel, messenger_page_id: 'page-1', unread_count: 0,
  last_message_at: new Date().toISOString(), last_customer_message_at: new Date().toISOString(), contact: { id: 'p1' } }) as unknown as Conversation;
const answer = (body: unknown, status = 409) => h.authFetch.mockImplementation(async (url: string) => (url === '/api/whatsapp/send' ? Response.json(body, { status }) : Response.json({})));
const sent = () => h.authFetch.mock.calls.filter(([url]) => url === '/api/whatsapp/send').map(([, init]) => JSON.parse(init.body));
const file = { kind: 'image', mediaUrl: '/m/a.png', path: 'account-a1/a.png', filename: 'a.png' } as unknown as Parameters<ComposerProps['onSendMedia']>[0];

beforeEach(() => {
  for (const fn of [h.authFetch, h.error, h.warning, h.remove]) fn.mockReset();
  h.remove.mockResolvedValue(undefined);
  h.channels = { data: { enabled: ['whatsapp'], channels: {}, messenger: { available: true, unavailableReason: null, inUse: true } }, loading: false };
  h.pages = [{ id: 'page-1', label: 'Shop', status: 'active' }];
  answer({ message_id: 'm1' }, 200);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const nothing = { addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: () => null, querySelectorAll: () => [], matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }) };
  vi.stubGlobal('window', { ...nothing, dispatchEvent: vi.fn() });
  vi.stubGlobal('document', { ...nothing, visibilityState: 'visible' });
  vi.stubGlobal('requestAnimationFrame', () => 0);
});

/** The thread, running, with a reply box that holds `box`. */
function thread(conversation = chat()) {
  const state = { conversation };
  const updates: unknown[] = [];
  const box = { text: '' };
  const view = mount(() => MessageThread({ conversation: state.conversation, contact: { id: 'p1' }, messages: [], typedTexts: new Map(), features: null,
    onMessagesLoaded: vi.fn(), onNewMessage: vi.fn(), onUpdateMessage: (_id: string, update: unknown) => updates.push(update), onStatusChange: vi.fn(), onAssignChange: vi.fn() } as never));
  const composer = () => {
    const props = elements(view.result()).find((e) => e.type === MessageComposer)!.props as unknown as ComposerProps;
    (props.actionsRef as { current: unknown }).current = { writeReply: vi.fn(), takeBack: (words: string) => { if (box.text) return box.text === words; box.text = words; return true; } };
    return props;
  };
  return { view, composer, updates, box, open(next: Conversation) { composer(); state.conversation = next; view.rerender(); } };
}

describe('the thread', () => {
  it('gives every text and file its own request id; WhatsApp gets none', async () => {
    const { composer } = thread();
    expect(await composer().onSend('Hello')).toBe(true);
    expect(await composer().onSendMedia(file)).toBe(true);
    const ids = sent().map((body) => body.client_request_id);
    expect(ids).toEqual([expect.stringMatching(UUID), expect.stringMatching(UUID)]);
    expect(ids[0]).not.toBe(ids[1]);
    h.authFetch.mockClear();
    await thread(chat('c1', 'whatsapp')).composer().onSend('Hello');
    expect(sent()[0]).not.toHaveProperty('client_request_id');
  });

  it('gives a text back that was refused and not stored, never over newer words', async () => {
    answer({ error: 'messenger_window_closed' });
    const one = thread();
    await one.composer().onSend('A long answer');
    expect(one.box.text).toBe('A long answer');
    const two = thread();
    const { onSend } = two.composer();
    two.box.text = 'newer';
    await onSend('A long answer');
    expect(two.box.text).toBe('newer');
  });

  it('gives it back only in its own chat', async () => {
    let refuse: (response: Response) => void = () => {};
    h.authFetch.mockImplementation((url: string) => (url === '/api/whatsapp/send' ? new Promise((resolve) => { refuse = resolve; }) : Promise.resolve(Response.json({}))));
    const t = thread();
    const sending = t.composer().onSend('For c1');
    t.open(chat('c2'));
    refuse(Response.json({ error: 'rate_limited' }, { status: 429 }));
    await sending;
    expect(t.box.text).toBe('');
    t.open(chat('c1'));
    expect(t.box.text).toBe('For c1');
  });

  it.each([
    ['stored as failed', { error: 'meta_error', message_id: 'm1' }, 502],
    ['unclear', { error: 'delivery_uncertain', message_id: 'm1' }, 409],
    ['no answer of ours', {}, 504],
  ])('leaves the box alone when the message is %s', async (_, body, status) => {
    answer(body, status);
    const t = thread();
    await t.composer().onSend('Hello');
    expect(t.box.text).toBe('');
  });

  it('is read-only once the server says that the channel is off', async () => {
    answer({ error: 'Not possible here', code: 'channel_not_supported' });
    const t = thread();
    expect(t.composer().messengerReply).toBe('open');
    await t.composer().onSend('Hello');
    await t.view.settle();
    expect(t.composer().messengerReply).toBe('off');
    expect(t.box.text).toBe('Hello');
  });

  it('keeps the file of a stored failed message; one that was not stored is deleted, and the member is told to attach it again', async () => {
    answer({ error: 'media_refused', message_id: 'm1' });
    await thread().composer().onSendMedia(file);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.error).toHaveBeenLastCalledWith('sendFailed: failure.media_refused', undefined);
    answer({ error: 'rate_limited' }, 429);
    await thread().composer().onSendMedia(file);
    expect(h.remove).toHaveBeenCalledTimes(1);
    expect(h.error).toHaveBeenLastCalledWith('sendFailed: failure.rate_limited', { description: 'attachAgain' });
  });
});

describe('the chat preview', () => {
  /** Its body, running; `ChatPreview` draws it inside the window. */
  function preview() {
    const body = elements(ChatPreviewWindow()).find((e) => e.name === 'PreviewBody') as Drawn;
    const view = mount(() => (body.type as (props: unknown) => unknown)(body.props));
    return { view, drawn: () => elements(view.result()), box: () => elements(view.result()).find((e) => 'data-preview-text' in e.props)?.props,
      closed: () => elements(view.result()).find((e) => 'data-preview-closed' in e.props)?.props.children };
  }
  const ChatPreviewWindow = () => mount(() => ChatPreview({ conversation: chat(), name: 'Asha', revision: 0, humanAgent: false, canReply: true, onClose: vi.fn(), onOpenChat: vi.fn() })).result();

  it('closes its box when the channel turns out to be off', async () => {
    answer({ error: 'Not possible here', code: 'channel_not_supported' });
    const p = preview();
    (p.box()!.onChange as (e: unknown) => void)({ target: { value: 'Hello' } });
    p.view.rerender();
    (find(p.drawn(), 'form')!.props.onSubmit as (e: unknown) => void)({ preventDefault: vi.fn() });
    await p.view.settle();
    expect(sent()[0].client_request_id).toMatch(UUID);
    expect(p.box()).toBeUndefined();
    expect(p.closed()).toBe('readOnly');
  });

  it('waits, disabled, for the channel state, and says what is wrong with the Page', () => {
    h.channels = { data: null, loading: true };
    expect(preview().box()).toMatchObject({ disabled: true });
    h.channels = { data: { messenger: { inUse: true } }, loading: false };
    expect(preview().box()).toMatchObject({ disabled: false });
    h.pages = [{ id: 'page-1', label: 'Shop', status: 'token_invalid' }];
    const broken = preview();
    expect(broken.box()).toBeUndefined();
    expect(broken.closed()).toBe('failure.messenger_token_invalid');
  });
});
