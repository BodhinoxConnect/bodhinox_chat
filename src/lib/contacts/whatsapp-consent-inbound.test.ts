// v1.1-h with the database and the senders mocked: what counts as consent, the order (consent first, then one
// reply), which sender is used, and what happens when a reply is refused or unclear. SQL and replay on a real
// database: whatsapp-consent-inbound.integration.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>, rows: [] as unknown[], order: [] as string[],
  text: vi.fn(), buttons: vi.fn(), dispatch: vi.fn(), apply: vi.fn(), applyAll: vi.fn(), start: vi.fn(), suspended: false, number: { status: 'connected', access_token: 'x' },
}));
vi.mock('./consent-settings', async (original) => {
  const actual = await original<typeof import('./consent-settings')>();
  return { ...actual, workerWhatsAppConsentSettings: async () => ({ ...actual.DEFAULT_WHATSAPP_CONSENT_SETTINGS, ...h.settings }) };
});
vi.mock('./consent', async (original) => ({ ...(await original<typeof import('./consent')>()), applyConsentKeyword: h.apply }));
vi.mock('./channel-consent', async (original) => ({ ...(await original<typeof import('./channel-consent')>()), applyConsentAllChannels: h.applyAll }));
vi.mock('./consent-order', () => ({ recordStart: h.start }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_context: unknown, fn: (tx: unknown) => unknown) => fn({
  $queryRaw: async () => h.rows, $executeRaw: async () => { h.order.push('audit'); return 1; },
  conversations: { findFirst: async () => ({ channel: 'whatsapp', whatsapp_config_id: null }) },
}) }));
vi.mock('@/lib/billing/suspension', () => ({ isSuspended: async () => h.suspended }));
vi.mock('@/lib/whatsapp/numbers', async (original) => ({ ...(await original<typeof import('@/lib/whatsapp/numbers')>()), getNumberConfig: async () => h.number }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: h.text }));
vi.mock('@/lib/flows/meta-send', () => ({ engineSendInteractiveButtons: h.buttons }));
vi.mock('@/lib/jobs/dispatch', async (original) => ({ ...(await original<typeof import('@/lib/jobs/dispatch')>()), dispatchOnce: h.dispatch }));

import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import { recordWhatsAppConsent, replyToWhatsAppConsent, resolveWhatsAppInboundConsent } from './whatsapp-consent-inbound';

const ID = '00000000-0000-4000-8000-000000000001';
const STOP_ID = '00000000-0000-4000-8000-000000000002';
const message = (overrides: Partial<MessageActionsPayload> = {}): MessageActionsPayload => ({
  kind: 'message', accountId: ID, conversationId: ID, contactId: ID, userId: ID, messageId: STOP_ID, metaMessageId: 'wamid.1',
  interactiveReplyId: null, contentType: 'text', contentText: '', wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false, ...overrides,
});
const tap = (id: string, extra: Partial<MessageActionsPayload> = {}) => message({ contentType: 'interactive', interactiveReplyId: id, contentText: 'Resubscribe', ...extra });
let stages: Map<string, unknown>;
const stage = async <T>(name: string, action: () => Promise<T>): Promise<T> => { const result = await action(); stages.set(name, result); return result; };
async function run(input: MessageActionsPayload) {
  const resolved = await resolveWhatsAppInboundConsent(input, input.contentText ?? '');
  if (await recordWhatsAppConsent({} as never, input, resolved)) await replyToWhatsAppConsent(input, resolved, stage);
}

beforeEach(() => {
  vi.resetAllMocks();
  stages = new Map();
  h.settings = {}; h.rows = [{ ok: true }]; h.order = []; h.suspended = false; h.number = { status: 'connected', access_token: 'x' };
  h.dispatch.mockImplementation(async (_account: string, _key: string, send: () => unknown) => { h.order.push('send'); return send(); });
  h.apply.mockImplementation(async () => { h.order.push('consent'); });
  h.start.mockImplementation(async () => { h.order.push('consent'); return true; });
  h.applyAll.mockImplementation(async () => { h.order.push('consent-all'); return true; });
});

describe('resolveWhatsAppInboundConsent', () => {
  it('reads built-in and own words as the whole message only, opt-out first', async () => {
    h.settings = { opt_out_keywords: ['baja', 'start'], opt_in_keywords: ['alta'] };
    const keyword = async (text: string) => (await resolveWhatsAppInboundConsent(message({ contentText: text }), text)).keyword;
    expect(await keyword(' Baja ')).toBe('opt_out');
    expect(await keyword('STOP')).toBe('opt_out');
    expect(await keyword('START')).toBe('opt_out');
    expect(await keyword('alta')).toBe('opt_in');
    expect(await keyword('please baja')).toBeNull();
  });
  it('keeps a template quick reply on the built-in opt-out words', async () => {
    h.settings = { opt_out_keywords: ['baja'] };
    const resolve = (label: string) => resolveWhatsAppInboundConsent(tap('PAYLOAD', { templateQuickReply: true, contentText: label }), label);
    expect(await resolve('Stop promotions')).toMatchObject({ keyword: 'opt_out', via: 'quick_reply' });
    expect(await resolve('baja')).toMatchObject({ keyword: null, via: null });
    expect(await resolve('Start')).toMatchObject({ keyword: null, via: null });
  });
  it('honours the Resubscribe button only when the database check finds it', async () => {
    const id = `bnx_resub:${STOP_ID}`;
    expect(await resolveWhatsAppInboundConsent(tap(id), 'Resubscribe')).toMatchObject({ keyword: 'opt_in', via: 'resubscribe_button' });
    expect(await resolveWhatsAppInboundConsent(tap('start'), 'START')).toMatchObject({ keyword: null });
    h.rows = [];
    expect(await resolveWhatsAppInboundConsent(tap(id), 'Resubscribe')).toMatchObject({ keyword: null, via: null });
  });
});

describe('recordWhatsAppConsent and replyToWhatsAppConsent', () => {
  it('records the consent and sends nothing without a saved reply', async () => {
    await run(message({ contentText: 'STOP' }));
    expect(h.apply).toHaveBeenCalledWith(expect.anything(), ID, ID);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(stages.size).toBe(0);
  });
  it('does nothing for an ordinary message', async () => {
    h.settings = { opt_out_reply: 'Done.' };
    await run(message({ contentText: 'hello' }));
    expect(h.order).toEqual([]);
  });
  it('sends a plain service text after the consent, keyed to the message', async () => {
    h.settings = { opt_out_reply: 'Done.' };
    await run(message({ contentText: 'STOP' }));
    expect(h.order).toEqual(['consent', 'send']);
    expect(h.dispatch).toHaveBeenCalledWith(ID, `consent:${STOP_ID}:opt_out`, expect.any(Function));
    expect(h.text).toHaveBeenCalledWith(expect.objectContaining({ text: 'Done.', serviceMessage: true }));
    expect(stages.get('consent_reply:opt_out')).toBe('sent');
  });
  it('adds the button to the opt-out reply only', async () => {
    h.settings = { opt_out_reply: 'Done.', opt_in_reply: 'Welcome back.', resubscribe_button: true };
    await run(message({ contentText: 'STOP' }));
    expect(h.buttons).toHaveBeenCalledWith(expect.objectContaining({ bodyText: 'Done.', serviceMessage: true,
      buttons: [{ id: `bnx_resub:${STOP_ID}`, title: 'Resubscribe' }] }));
    expect(h.text).not.toHaveBeenCalled();
    await run(message({ contentText: 'START' }));
    expect(h.buttons).toHaveBeenCalledTimes(1);
    expect(h.text).toHaveBeenCalledWith(expect.objectContaining({ text: 'Welcome back.' }));
    h.settings = { ...h.settings, resubscribe_label: 'Come back' };
    await run(message({ contentText: 'STOP' }));
    expect(h.buttons.mock.calls[1][0].buttons[0].title).toBe('Come back');
  });
  it('changes every channel when the workspace chose that', async () => {
    h.settings = { all_channels: true };
    await run(message({ contentText: 'STOP' }));
    expect(h.applyAll).toHaveBeenCalledWith(ID, ID, 'opted_out', 'whatsapp');
    expect(h.apply).not.toHaveBeenCalled();
    await run(message({ contentText: 'START' }));
    expect(h.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: STOP_ID }), 'whatsapp', true);
  });
  it('writes an audit row for a button tap', async () => {
    await run(tap(`bnx_resub:${STOP_ID}`));
    expect(h.order).toEqual(['consent', 'audit']);
    h.order = [];
    await run(message({ contentText: 'START' }));
    expect(h.order).toEqual(['consent']);
  });
  it('a START or a tap that a later opt-out overtook gets no confirmation and no audit row', async () => {
    h.settings = { opt_in_reply: 'Welcome back.' };
    h.start.mockResolvedValue(false);
    await run(message({ contentText: 'START' }));
    await run(tap(`bnx_resub:${STOP_ID}`));
    expect(h.order).toEqual([]);
  });
  it('skips a suspended workspace, a disconnected number and a blocked contact before any send', async () => {
    h.settings = { opt_out_reply: 'Done.' };
    h.suspended = true;
    await run(message({ contentText: 'STOP' }));
    expect(stages.get('consent_reply:opt_out')).toBe('skipped:workspace_suspended');
    h.suspended = false; h.number = { status: 'disconnected', access_token: '' };
    await run(message({ contentText: 'STOP' }));
    expect(stages.get('consent_reply:opt_out')).toBe('skipped:number_unavailable');
    h.rows = [];
    await run(message({ contentText: 'STOP' }));
    expect(stages.get('consent_reply:opt_out')).toBe('skipped:contact_blocked');
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.apply).toHaveBeenCalledTimes(3);
  });
  it.each([
    [new NoNumberError('disconnected'), 'number_unavailable'],
    [Object.assign(new Error('refused'), { name: 'StagingSendRefusedError' }), 'staging_refused'],
  ])('treats a send refused before the provider as a skip: %s', async (error, code) => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    h.settings = { opt_out_reply: 'Done.' };
    h.dispatch.mockRejectedValueOnce(error);
    await run(message({ contentText: 'STOP' }));
    expect(stages.get('consent_reply:opt_out')).toBe(`skipped:${code}`);
  });
  it('treats a rejection as a skip and lets an unclear result through, logging no text', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    h.settings = { opt_out_keywords: ['secretword'], opt_out_reply: 'private reply' };
    h.text.mockRejectedValueOnce(Object.assign(Object.create(MetaApiError.prototype), { message: 'private reply', httpStatus: 400 }));
    await run(message({ contentText: 'secretword' }));
    expect(stages.get('consent_reply:opt_out')).toBe('skipped:provider_rejected');
    h.dispatch.mockRejectedValueOnce(new UncertainDispatchError());
    await expect(run(message({ contentText: 'secretword' }))).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(info).toHaveBeenCalled();
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/private reply|secretword/);
    info.mockRestore();
  });
});
