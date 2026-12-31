import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.3-f: which refusals take a step's Failed path, the checks before it is taken, and every message
// step's behaviour in the advance loop. Senders and the database are fakes here;
// ../send-failure-path.integration.test.ts proves the intents on PostgreSQL.
const h = vi.hoisted(() => ({
  queries: [] as { sql: string; values: unknown[] }[],
  intents: [] as unknown[],
  recorded: [] as { code: string | null }[],
  logFails: false,
  lastCustomerAt: new Date() as Date | null,
  queryFails: false,
  events: [] as { type: string; key: string | null; payload: Record<string, unknown> }[],
  vars: vi.fn(),
  ended: [] as { status: string; reason: string }[],
  channel: 'whatsapp',
  instagramOpen: true,
  send: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('@/lib/whatsapp/bot-pause', async (load) => ({ ...(await load<typeof import('@/lib/whatsapp/bot-pause')>()), automatedSendStopReason: h.stop }));
vi.mock('@/lib/db/prisma', async (load) => ({ ...(await load<typeof import('@/lib/db/prisma')>()), getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      h.queries.push({ sql: strings.join('?'), values });
      if (h.queryFails) throw new Error('db down');
      if (strings.join('?').includes('flow_run_events')) return h.recorded;
      return strings.join('?').includes('outbound_intents') ? h.intents : [{ last_customer_at: h.lastCustomerAt }];
    },
  }),
}));
vi.mock('./run', async (load) => ({
  ...(await load<typeof import('./run')>()),
  logEvent: async (_db: unknown, _run: string, type: string, key: string | null, payload: Record<string, unknown> = {}) => { if (h.logFails) throw new Error('db down'); h.events.push({ type, key, payload }); },
}));
vi.mock('./commerce', async (load) => ({ ...(await load<typeof import('./commerce')>()), setRunVars: h.vars }));
vi.mock('./control', async (load) => ({
  ...(await load<typeof import('./control')>()),
  endRun: async (_db: unknown, _run: string, status: string, reason: string) => { h.ended.push({ status, reason }); return true; },
  scheduleReplyTimeout: async () => undefined,
  textValues: async () => ({}),
}));
vi.mock('./send', async (load) => ({
  ...(await load<typeof import('./send')>()),
  sendButtonsAndSuspend: (_db: unknown, _run: unknown, node: { node_key: string }) => h.send(node.node_key),
  sendListAndSuspend: (_db: unknown, _run: unknown, node: { node_key: string }) => h.send(node.node_key),
  sendCards: (_db: unknown, _run: unknown, node: { node_key: string }) => h.send(node.node_key),
  sendTemplateNode: (_db: unknown, _run: unknown, node: { node_key: string }) => h.send(node.node_key),
  templateSuppression: async () => null,
}));
vi.mock('./crm', async (load) => ({
  ...(await load<typeof import('./crm')>()),
  sendAskPrompt: (_run: unknown, node: { node_key: string }) => h.send(node.node_key),
  sendFormForNode: (_run: unknown, node: { node_key: string }) => h.send(node.node_key),
}));
const keyOf = (intent: string) => intent.split(':')[2];
vi.mock('@/lib/actions/send', async (load) => ({
  ...(await load<typeof import('@/lib/actions/send')>()),
  sendOnChannel: async (o: { key: string }) => { await h.send(keyOf(o.key)); return { whatsapp_message_id: 'wamid.1' }; },
}));
vi.mock('../channel-send', async (load) => ({
  ...(await load<typeof import('../channel-send')>()),
  runChannel: async () => h.channel,
  flowSend: async (_run: unknown, key: string) => { await h.send(keyOf(key)); return { whatsapp_message_id: 'wamid.1' }; },
}));
vi.mock('@/lib/commerce/catalog-send', async (load) => ({
  ...(await load<typeof import('@/lib/commerce/catalog-send')>()),
  commerceMessageFromNode: () => ({}),
  sendCommerceMessage: async (o: { intentKey: string }) => { await h.send(keyOf(o.intentKey)); return { whatsappMessageId: 'wamid.1' }; },
}));
vi.mock('@/lib/channels/sender', async (load) => ({
  ...(await load<typeof import('@/lib/channels/sender')>()),
  instagramAutomatedWindowOpen: async () => h.instagramOpen,
}));

import { ChannelUnavailableError } from '@/lib/channels/sender';
import { CommerceSendError } from '@/lib/commerce/catalog-send';
import { InstagramError } from '@/lib/instagram/errors';
import { InstagramGraphInputError } from '@/lib/instagram/graph';
import { NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { BotRepliesPausedError, ConsentSuppressedError } from '@/lib/whatsapp/bot-pause-error';
import { FormSendError } from '@/lib/whatsapp/forms/send';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import { TemplateSendRefusedError } from '@/lib/whatsapp/template-send-params';
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';
import { advanceFromNodeKey, claimReplyTransition } from '../engine';
import type { FlowNodeRow, FlowRunRow } from '../types';
import { divertSendFailure, recordedFailurePath, sendFailureCode, takeSendFailurePath, windowClosedFailurePath } from './send-failure';

const meta = (httpStatus: number, code?: number) => new MetaApiError('Private text from Meta', { httpStatus, code });
const run = (): FlowRunRow => ({
  id: 'run1', account_id: 'acc1', flow_id: 'flow1', user_id: 'user1', contact_id: 'contact1', conversation_id: 'conv1',
  status: 'active', current_node_key: null, vars: {}, reprompt_count: 0, transition_seq: 4,
} as unknown as FlowRunRow);
const step = (node_type: string, config: Record<string, unknown> = {}, node_key = 'first') =>
  ({ id: node_key, flow_id: 'flow1', node_key, node_type, config } as unknown as FlowNodeRow);
const chain = { select: () => chain, eq: () => chain, is: () => chain, update: () => chain, maybeSingle: async () => ({ data: null, error: null }),
  then: (done: (r: unknown) => unknown) => done({ data: [{ id: 'run1' }], error: null }) };
const db = { from: () => chain } as never;

beforeEach(() => {
  vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
  Object.assign(h, { queries: [], intents: [], recorded: [], logFails: false, lastCustomerAt: new Date(), queryFails: false, events: [], ended: [], channel: 'whatsapp', instagramOpen: true });
  h.vars.mockReset().mockResolvedValue(undefined);
  h.send.mockReset().mockResolvedValue('wamid.1');
  h.stop.mockReset().mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

// The End step is optional: a step with no next step ends the run as completed, never as failed.
// (Kept here for this file's fake senders and database.)
describe('a step with no next step', () => {
  it.each(['', undefined])('ends the run as completed after sending (next %j)', async (next) => {
    await advanceFromNodeKey(db, run(), 'first', new Map([['first', step('send_message', { text: 'Hi', next_node_key: next })]]));
    expect(h.send.mock.calls.map((c) => c[0])).toEqual(['first']);
    expect(h.ended).toEqual([{ status: 'completed', reason: 'end_node' }]);
    expect(h.events.filter((e) => e.type === 'error')).toEqual([]);
  });

  it('a randomizer path or condition branch with no next step ends the run as completed', async () => {
    await advanceFromNodeKey(db, run(), 'first', new Map([['first', step('randomizer', { sticky: false, paths: [{ id: 'A', weight: 100, next_node_key: '' }] })]]));
    await advanceFromNodeKey(db, run(), 'first', new Map([['first', step('condition', { subject: 'var', subject_key: 'x', operator: 'is_set', true_next: 'gone', false_next: '' })]]));
    expect(h.ended).toEqual([{ status: 'completed', reason: 'end_node' }, { status: 'completed', reason: 'end_node' }]);
  });

  it("an old flow's End step still ends the run as before", async () => {
    await advanceFromNodeKey(db, run(), 'first', new Map([
      ['first', step('send_message', { text: 'Hi', next_node_key: 'done' })], ['done', step('end', {}, 'done')],
    ]));
    expect(h.ended).toEqual([{ status: 'completed', reason: 'end_node' }]);
  });

  it('a reply to a step with no next step keeps the run on that step (so the advance after it ends the run)', async () => {
    const updates: Record<string, unknown>[] = [];
    const rec = { ...chain, update: (row: Record<string, unknown>) => { updates.push(row); return rec; }, select: () => rec, eq: () => rec };
    const waiting = { ...run(), current_node_key: 'ask' } as FlowRunRow;
    expect(await claimReplyTransition({ from: () => rec } as never, waiting, '', { vars: { name: 'Ana' } })).toBe(true);
    expect(updates[0]).toMatchObject({ current_node_key: 'ask', transition_seq: 5, vars: { name: 'Ana' } });
  });
});

describe('sendFailureCode', () => {
  it.each<[string, unknown]>([
    ['an unclear outcome', new UncertainDispatchError()],
    ['a paused bot', new BotRepliesPausedError()],
    ['an opted-out contact', new ConsentSuppressedError()],
    ['a staging refusal', new StagingSendRefusedError('WhatsApp')],
    ['a send that never started', new NotDispatchedError('read failed')],
    ['a TypeError', new TypeError('x')],
    ['a plain error', new Error('contact not found')],
    ['a thrown string', 'x'],
    ['Meta 500', meta(500, 131026)],
    ['Meta 502', meta(502)],
    ['Meta 408 (a timeout)', meta(408)],
    ['Meta "something went wrong" on a 4xx', meta(400, 131000)],
    ['Instagram meta_error', new InstagramError('meta_error')],
    ['Instagram rate_limited', new InstagramError('rate_limited')],
    ['Instagram identity_busy', new InstagramError('identity_busy')],
    ['Commerce workspace_manual_blocked', new CommerceSendError('workspace_manual_blocked')],
    ['Commerce demo_workspace', new CommerceSendError('demo_workspace')],
    ['Commerce conversation_not_found', new CommerceSendError('conversation_not_found')],
    ['Form conversation_not_found', new FormSendError('conversation_not_found')],
  ])('%s never takes the path', (_name, error) => { expect(sendFailureCode(error)).toBeNull(); });

  it.each<[string, unknown]>([
    ['meta_131026', meta(400, 131026)],
    ['meta_130429', meta(429, 130429)],
    ['meta_error', meta(403)],
    ['send_refused', meta(400, -1)],
    ['no_number', new NoNumberError('none')],
    ['template_refused', new TemplateSendRefusedError('Private detail')],
    ['channel_not_supported', new ChannelUnavailableError('list')],
    ['instagram_input', new InstagramGraphInputError('Private detail')],
    ['window_closed', new InstagramError('instagram_window_closed')],
    ['instagram_token_invalid', new InstagramError('instagram_token_invalid')],
    ['contact_blocked', new InstagramError('contact_blocked')],
    ['window_closed', new CommerceSendError('window_closed')],
    ['commerce_no_catalog', new CommerceSendError('no_catalog')],
    ['window_closed', new FormSendError('window_closed')],
    ['form_form_not_published', new FormSendError('form_not_published')],
  ])('%s', (code, error) => {
    expect(sendFailureCode(error)).toBe(code);
    expect(code).toMatch(/^[a-z0-9_]{1,64}$/);
  });
});

describe('takeSendFailurePath', () => {
  const wired = step('send_message', { failure_next: 'backup' }, 'a_b');

  it('does nothing, without a query, when the switch is off or the port is not connected', async () => {
    expect(await takeSendFailurePath(db, run(), step('send_message', { failure_next: '' }), 'meta_1')).toBeNull();
    expect(await takeSendFailurePath(db, run(), step('send_message'), 'meta_1')).toBeNull();
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', '');
    expect(await takeSendFailurePath(db, run(), wired, 'meta_1')).toBeNull();
    expect(await windowClosedFailurePath(db, run(), wired, 'whatsapp')).toBeNull();
    expect([h.queries, h.events]).toEqual([[], []]);
    expect(h.vars).not.toHaveBeenCalled();
  });

  it('is not taken when a message of the step may have gone out, or when that cannot be checked', async () => {
    h.intents = [{ '?column?': 1 }];
    expect(await takeSendFailurePath(db, run(), wired, 'meta_1')).toBeNull();
    expect(h.queries[0].values).toEqual(['acc1', 'acc1:flow:run1:a\\_b:%', 'acc1:flow:run1:a_b:4:0']);
    h.intents = [];
    h.queryFails = true;
    expect(await takeSendFailurePath(db, run(), wired, 'meta_1')).toBeNull();
    expect(h.events).toEqual([]);
  });

  it.each(['bot_paused', 'workspace_suspended', 'opted_out', 'recheck_failed'])('is not taken once automated sends are stopped (%s), also for a closed window', async (reason) => {
    h.stop.mockResolvedValue(reason);
    expect(await divertSendFailure(db, run(), wired, meta(429, 130429))).toBeNull();
    h.lastCustomerAt = null;
    expect(await windowClosedFailurePath(db, run(), wired, 'whatsapp')).toBeNull();
    expect(h.stop.mock.calls).toEqual([['acc1', 'conv1'], ['acc1', 'conv1']]);
    expect(h.events).toEqual([]);
    expect(h.vars).not.toHaveBeenCalled();
  });

  it('with the Instagram limit protection on, a WhatsApp limit is never parked: it takes the path as before (backlog 262)', async () => {
    vi.stubEnv('INSTAGRAM_ENABLED', 'true');
    vi.stubEnv('INSTAGRAM_LIMIT_PROTECTION_ENABLED', 'true');
    for (const [status, code] of [[429, 130429], [400, 368], [400, 4]] as const)
      expect(await divertSendFailure(db, run(), wired, meta(status, code))).toBe('backup');
  });

  it('logs one event with the code and stores last_error_code', async () => {
    expect(await divertSendFailure(db, run(), wired, meta(400, 131026))).toBe('backup');
    expect(h.events).toEqual([{ type: 'error', key: 'a_b', payload: { reason: 'send_failed_path_taken', code: 'meta_131026', node_type: 'send_message', to: 'backup', transition_seq: 4, reprompt_count: 0 } }]);
    expect(h.vars.mock.calls[0][2]).toEqual({ last_error_code: 'meta_131026' });
  });

  it('still continues when the variable cannot be stored', async () => {
    h.vars.mockRejectedValue(new Error('db down'));
    expect(await takeSendFailurePath(db, run(), wired, 'no_number')).toBe('backup');
    expect(h.events.map((e) => e.payload.reason)).toEqual(['send_failed_path_taken', 'send_failure_var_failed']);
  });
});

describe('a re-run after the path was taken', () => {
  const wired = step('send_message', { failure_next: 'backup' }, 'a_b');

  it('follows the recorded path of this visit and stores the code again, without a second event', async () => {
    h.recorded = [{ code: 'meta_131026' }];
    expect(await recordedFailurePath(db, run(), wired)).toBe('backup');
    expect(h.queries[0].values).toEqual(['acc1', 'run1', 'a_b', 'send_failed_path_taken', '4', '0']);
    expect(h.vars.mock.calls[0][2]).toEqual({ last_error_code: 'meta_131026' });
    expect(h.events).toEqual([]);
  });

  it('is nothing without a record, on a failed read, unconnected (no query) or switched off (no query)', async () => {
    expect(await recordedFailurePath(db, run(), wired)).toBeNull();
    h.recorded = [{ code: 'meta_131026' }];
    h.queryFails = true;
    expect(await recordedFailurePath(db, run(), wired)).toBeNull();
    Object.assign(h, { queryFails: false, queries: [] });
    expect(await recordedFailurePath(db, run(), step('send_message'))).toBeNull();
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', '');
    expect(await recordedFailurePath(db, run(), wired)).toBeNull();
    expect(h.queries).toEqual([]);
  });

  it('never throws: a path that cannot be recorded is not taken', async () => {
    h.logFails = true;
    expect(await takeSendFailurePath(db, run(), wired, 'meta_1')).toBeNull();
    expect(h.vars).not.toHaveBeenCalled();
  });
});

describe('the 24-hour window check', () => {
  const wired = step('send_message', { failure_next: 'backup' });
  const old = () => new Date(Date.now() - 25 * 3_600_000);

  it('diverts only a closed WhatsApp window of a free-form step', async () => {
    expect(await windowClosedFailurePath(db, run(), wired, 'whatsapp')).toBeNull();
    h.lastCustomerAt = old();
    expect(await windowClosedFailurePath(db, run(), wired, 'whatsapp')).toBe('backup');
    h.lastCustomerAt = null;
    expect(await windowClosedFailurePath(db, run(), wired, 'whatsapp')).toBe('backup');
    h.queries = [];
    expect(await windowClosedFailurePath(db, run(), wired, 'instagram')).toBeNull();
    expect(await windowClosedFailurePath(db, run(), step('send_template', { failure_next: 'backup' }), 'whatsapp')).toBeNull();
    expect(h.queries).toEqual([]);
  });

  it('counts a failed read as open', async () => {
    h.lastCustomerAt = old();
    h.queryFails = true;
    expect(await windowClosedFailurePath(db, run(), wired, 'whatsapp')).toBeNull();
  });
});

describe('the advance loop', () => {
  const TYPES: [string, string, string][] = [
    ['send_message', 'whatsapp', 'send_text_failed'], ['send_media', 'whatsapp', 'send_media_failed'],
    ['send_buttons', 'whatsapp', 'send_buttons_failed'], ['send_list', 'whatsapp', 'send_list_failed'],
    ['send_template', 'whatsapp', 'send_template_failed'], ['send_product', 'whatsapp', 'send_product_failed'],
    ['send_product_list', 'whatsapp', 'send_product_list_failed'], ['send_catalog', 'whatsapp', 'send_catalog_failed'],
    ['collect_input', 'whatsapp', 'collect_input_prompt_failed'], ['ask_media', 'whatsapp', 'ask_media_prompt_failed'],
    ['ask_location', 'whatsapp', 'ask_location_prompt_failed'], ['ask_address', 'whatsapp', 'ask_address_prompt_failed'],
    ['send_form', 'whatsapp', 'send_form_failed'], ['send_card', 'instagram', 'send_card_failed'], ['send_gallery', 'instagram', 'send_gallery_failed'],
    ['send_location', 'whatsapp', 'send_location_failed'],
  ];
  const card = { title: 'Card', buttons: [] };
  const walk = (type: string, config: Record<string, unknown> = {}) => advanceFromNodeKey(db, run(), 'first', new Map([
    ['first', step(type, { text: 'Hi', body_text: 'Hi', prompt_text: 'Hi', media_type: 'image', latitude: 1, longitude: 2, next_node_key: 'done', card, cards: [card], ...config })],
    ['done', step('end', {}, 'done')],
    ['backup', step('send_message', { text: 'Backup', next_node_key: 'done' }, 'backup')],
  ]));
  const failFirst = (error: unknown) => h.send.mockImplementation(async (key: string) => { if (key === 'first') throw error; return 'wamid.2'; });

  it.each(TYPES)('%s: a definite refusal continues at the Failed path and the run completes', async (type, channel) => {
    h.channel = channel;
    failFirst(meta(400, 131026));
    await walk(type, { failure_next: 'backup' });
    expect(h.send.mock.calls.map((c) => c[0])).toEqual(['first', 'backup']);
    expect(h.ended.map((e) => e.status)).toEqual(['completed']);
    expect(h.events.filter((e) => e.payload.reason === 'send_failed_path_taken')).toHaveLength(1);
  });

  it.each(TYPES)('%s: an unclear outcome never does', async (type, channel, reason) => {
    h.channel = channel;
    failFirst(new UncertainDispatchError());
    await walk(type, { failure_next: 'backup' });
    expect(h.send.mock.calls.map((c) => c[0])).toEqual(['first']);
    expect(h.ended).toEqual([{ status: 'failed', reason }]);
  });

  it.each(TYPES)('%s: unconnected, and switched off, the run fails exactly as before', async (type, channel, reason) => {
    h.channel = channel;
    failFirst(meta(400, 131026));
    const seen: unknown[] = [];
    for (const [flag, config] of [['true', {}], ['true', { failure_next: '' }], ['', { failure_next: 'backup' }]] as const) {
      vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', flag);
      Object.assign(h, { events: [], ended: [], queries: [] });
      h.send.mockClear();
      await walk(type, config);
      expect(h.ended).toEqual([{ status: 'failed', reason }]);
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(h.queries).toEqual([]);
      seen.push(h.events);
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });

  it('an Instagram run with a closed window takes the path only when it is connected', async () => {
    Object.assign(h, { channel: 'instagram', instagramOpen: false });
    await walk('send_message');
    expect(h.ended).toEqual([{ status: 'cancelled', reason: 'window_closed' }]);
    Object.assign(h, { events: [], ended: [] });
    await advanceFromNodeKey(db, run(), 'first', new Map([['first', step('send_message', { text: 'Hi', next_node_key: 'x', failure_next: 'done' })], ['done', step('end', {}, 'done')]]));
    expect(h.ended.map((e) => e.status)).toEqual(['completed']);
    expect(h.vars.mock.calls[0][2]).toEqual({ last_error_code: 'window_closed' });
    expect(h.send).not.toHaveBeenCalled();
  });

  it('a step its channel cannot run takes the path instead of going to a person', async () => {
    h.channel = 'instagram';
    await advanceFromNodeKey(db, run(), 'first', new Map([['first', step('send_template', { template_name: 't', failure_next: 'done' })], ['done', step('end', {}, 'done')]]));
    expect(h.vars.mock.calls[0][2]).toEqual({ last_error_code: 'channel_not_supported' });
    expect(h.ended.map((e) => e.status)).toEqual(['completed']);
  });
});
