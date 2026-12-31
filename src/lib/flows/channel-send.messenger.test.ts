// v2.3-g: what each kind of flow send becomes on Messenger, its limits at the edge, and that a refusal leaves no intent behind.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ file: null as null | { content_type: string; byte_size: bigint }, last: new Date(), row: {} as Record<string, unknown>,
  intents: [] as string[], sent: [] as { content: unknown; tag: boolean }[], refusal: null as string | null,
  /** What changed while Meta took the first message. */ later: {} as { refusal?: string; stop?: string } }));

vi.mock('./admin-client', () => ({ databaseAdmin: () => {
  const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: { channel: 'messenger' }, error: null }) };
  return { from: () => chain };
} }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, work: (tx: unknown) => unknown) => work({
  $executeRaw: async () => 1,
  $queryRaw: async (parts: TemplateStringsArray) => {
    const sql = parts.join('?');
    if (sql.includes('FROM media_objects')) return mock.file ? [mock.file] : [];
    if (sql.includes('JOIN messenger_pages')) return [{ allowed: true, messenger_page_id: 'row', page_id: '1', status: 'active', page_token_enc: 'enc', psid: '22',
      blocked_at: null, last_customer_at: mock.last, ...mock.row }];
    return [{ contact_id: 'contact' }];
  },
}) }));
vi.mock('@/lib/instagram/connection', () => ({ readToken: () => 'token', asWorker: async (accountId: string, work: (tx: unknown) => unknown) => (await import('@/lib/db/tenant')).withTenant({ accountId, role: 'owner' }, work as never) }));
vi.mock('@/lib/whatsapp/bot-pause', () => ({ assertBotRepliesEnabled: async () => undefined, automatedSendStopReason: async () => (mock.sent.length ? mock.later.stop : null) ?? null }));
vi.mock('@/lib/messenger/automation', () => ({ messengerAutomationRefusal: async () => (mock.sent.length ? mock.later.refusal : null) ?? mock.refusal }));
vi.mock('@/lib/storage/server', () => ({ ownMediaObject: (url: string) => (url.startsWith('/api/media/object') ? { bucket: 'flow-media', key: 'k' } : null), providerMediaUrl: async () => 'https://files.test/signed' }));
vi.mock('@/lib/jobs/dispatch', async (original) => ({ ...(await original<object>()), dispatchOnce: async (_a: string, key: string, action: () => Promise<unknown>) => { mock.intents.push(key); return action(); } }));
vi.mock('@/lib/messenger/graph', () => ({ sendMessage: async (_p: string, _t: string, _to: string, content: unknown, options: { humanAgentTag: boolean }) => {
  mock.sent.push({ content, tag: options.humanAgentTag });
  return { messageId: 'mid' };
} }));

import { flowSend, type FlowSend } from './channel-send';
import { sendFailureCode } from './engine/send-failure';

const base = { accountId: 'a', userId: 'u', conversationId: 'c', contactId: 'contact' };
const send = (what: FlowSend) => flowSend({ account_id: 'a', conversation_id: 'c' }, 'flow:1', what);
const buttons = (n: number, title = 'Yes') => Array.from({ length: n }, (_, i) => ({ id: `b${i}`, title }));
const list = (n: number, title = 'Row', bodyText = 'Pick'): FlowSend => ({ kind: 'list', args: { ...base, bodyText, buttonLabel: 'Open', sections: [{ rows: buttons(n, title) }] } });
const card = (title: string, n = 1) => ({ title, buttons: Array.from({ length: n }, () => ({ type: 'web_url' as const, title: 'Open', url: 'https://x.test' })) });
const media = (kind: 'image' | 'video' | 'audio' | 'document', link = '/api/media/object?x', caption?: string): FlowSend => ({ kind: 'media', args: { ...base, kind, link, caption } });

/** The refusal's reason code; nothing recorded, nothing sent. */
const refused = async (what: FlowSend) => {
  const error = await send(what).then(() => null, (e: unknown) => e);
  expect([mock.intents, mock.sent]).toEqual([[], []]);
  return sendFailureCode(error);
};

beforeEach(() => {
  vi.stubEnv('MESSENGER_ENABLED', 'true');
  vi.stubEnv('MESSENGER_HUMAN_AGENT_ENABLED', 'true');
  Object.assign(mock, { file: null, last: new Date(Date.now() - 1000), row: {}, intents: [], sent: [], refusal: null, later: {} });
});

describe('flow sends on Messenger', () => {
  it.each<[string, FlowSend, unknown]>([
    ['a text of 1,999', { kind: 'text', args: { ...base, text: 'x'.repeat(1999) } }, { text: 'x'.repeat(1999) }],
    ["a question's taps: quick replies, also above 640 characters", { kind: 'buttons', args: { ...base, bodyText: 'x'.repeat(641), buttons: buttons(4) } },
      { text: 'x'.repeat(641), quickReplies: Array.from({ length: 4 }, (_, i) => ({ title: 'Yes', payload: `b${i}` })) }],
    ['the buttons step: 3 real buttons under 640', { kind: 'buttons', menu: true, args: { ...base, headerText: 'H', bodyText: 'x'.repeat(637), buttons: buttons(3) } },
      { text: `H\n\n${'x'.repeat(637)}`, buttons: Array.from({ length: 3 }, (_, i) => ({ type: 'postback', title: 'Yes', payload: `b${i}` })) }],
    ['buttons with a link', { kind: 'button_template', args: { ...base, text: 'T', buttons: [{ type: 'web_url', title: 'Open', url: 'https://x.test' }] } },
      { text: 'T', buttons: [{ type: 'web_url', title: 'Open', url: 'https://x.test' }] }],
    ['a list of 13', list(13, 'x'.repeat(20)), { text: 'Pick', quickReplies: Array.from({ length: 13 }, (_, i) => ({ title: 'x'.repeat(20), payload: `b${i}` })) }],
    ['10 cards', { kind: 'cards', args: { ...base, cards: Array.from({ length: 10 }, () => card('x'.repeat(80), 3)) } }, { cards: Array.from({ length: 10 }, () => card('x'.repeat(80), 3)) }],
  ])('%s', async (_name, what, content) => {
    expect(await send(what)).toEqual({ whatsapp_message_id: 'mid', provider_message_id: 'mid' });
    expect([mock.intents, mock.sent]).toEqual([['flow:1'], [{ content, tag: false }]]);
  });

  it.each([['image', 'image/png', 'image'], ['video', 'video/mp4', 'video'], ['audio', 'audio/mpeg', 'audio'], ['document', 'application/pdf', 'file']] as const)(
    'a stored %s of 25 MB, by its real type', async (kind, mime, type) => {
      mock.file = { content_type: mime, byte_size: BigInt(25 * 1024 * 1024) };
      await send(media(kind, undefined, 'Look'));
      expect(mock.sent.map((s) => s.content)).toEqual([{ type, url: 'https://files.test/signed' }, { text: 'Look' }]);
      expect(mock.intents).toEqual(['flow:1', 'flow:1:caption']);
    });

  it.each([{ stop: 'bot_paused' }, { refusal: 'contact_opted_out' }, { refusal: 'channel_off' }])('the caption stays unsent when this came while Meta fetched the file: %o', async (later) => {
    mock.file = { content_type: 'image/png', byte_size: BigInt(1) };
    mock.later = later;
    expect(await send(media('image', undefined, 'Look'))).toMatchObject({ provider_message_id: 'mid' });
    expect([mock.intents, mock.sent.length]).toEqual([['flow:1'], 1]);
  });

  it.each<[string, FlowSend, string]>([
    ['a text of 2,000', { kind: 'text', args: { ...base, text: 'x'.repeat(2000) } }, 'text_too_long'],
    ['an empty text', { kind: 'text', args: { ...base, text: ' ' } }, 'invalid_request'],
    ['14 quick replies', list(14), 'invalid_request'],
    ['a title of 21', list(1, 'x'.repeat(21)), 'invalid_request'],
    ['641 characters above real buttons', { kind: 'buttons', menu: true, args: { ...base, bodyText: 'x'.repeat(641), buttons: buttons(1) } }, 'text_too_long'],
    ['4 real buttons', { kind: 'buttons', menu: true, args: { ...base, bodyText: 'T', buttons: buttons(4) } }, 'invalid_request'],
    ['11 cards', { kind: 'cards', args: { ...base, cards: Array.from({ length: 11 }, () => card('T')) } }, 'invalid_request'],
    ['a card title of 81', { kind: 'cards', args: { ...base, cards: [card('x'.repeat(81))] } }, 'invalid_request'],
    ["a file that is not in our storage", media('image', 'https://elsewhere.test/a.png'), 'unsupported_media'],
    ['a place', { kind: 'location', args: { ...base } as never }, 'channel_not_supported'],
    ['a request for the place', { kind: 'text', args: { ...base, text: 'Where?', request: 'location' } }, 'channel_not_supported'],
    ['a payment link', { kind: 'payment_link', args: { ...base, text: 'Pay', message: 'Pay', url: 'https://x.test' } }, 'channel_not_supported'],
  ])('refuses %s before an intent', async (_name, what, code) => { expect(await refused(what)).toBe(code); });

  it('refuses a stored file of another type, one byte too much, or a caption that is too long', async () => {
    mock.file = { content_type: 'image/webp', byte_size: BigInt(1) };
    expect(await refused(media('image'))).toBe('unsupported_media');
    mock.file = { content_type: 'image/png', byte_size: BigInt(25 * 1024 * 1024 + 1) };
    expect(await refused(media('image'))).toBe('unsupported_media');
    mock.file = { content_type: 'image/png', byte_size: BigInt(1) };
    expect(await refused(media('image', undefined, 'x'.repeat(2000)))).toBe('text_too_long');
  });

  it('refuses after 24 hours, a blocked person, a lost Page, a STOP and a switch that went off, before an intent', async () => {
    const text: FlowSend = { kind: 'text', args: { ...base, text: 'x' } };
    mock.last = new Date(Date.now() - 24 * 3_600_000);
    expect(await refused(text)).toBe('window_closed');
    mock.last = new Date();
    mock.row = { blocked_at: new Date() };
    expect(await refused(text)).toBe('contact_blocked');
    mock.row = { status: 'disconnected' };
    expect(await refused(text)).toBe('messenger_page_disconnected');
    mock.row = {};
    mock.refusal = 'channel_off';
    expect(await refused(text)).toBe('channel_not_supported');
    mock.refusal = 'contact_opted_out';
    // Not a send failure: the run ends as after any STOP.
    expect(await refused(text)).toBeNull();
  });
});
