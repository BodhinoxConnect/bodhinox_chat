import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';

const h = vi.hoisted(() => ({
  order: [] as string[],
  conversation: { channel: 'whatsapp' } as { channel: string; bot_paused?: boolean; bot_paused_until?: Date | null } | null,
  suspended: false,
  lastCustomerAt: new Date() as Date | null,
  uncertain: false,
  guardFails: false,
  intentSql: '',
  intentValues: [] as unknown[],
  flowSend: vi.fn(),
  resolveHoldingMessage: vi.fn(),
  notifyFlowFailed: vi.fn(),
  logEvent: vi.fn(),
  updates: [] as { values: Record<string, unknown>; filters: [string, unknown][] }[],
  updateError: null as null | { message: string },
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('FROM conversations')) return h.conversation ? [h.conversation] : [];
      if (sql.includes('FROM messages')) return [{ last_customer_at: h.lastCustomerAt, ad_referral_at: null }];
      if (sql.includes('outbound_intents')) {
        if (h.guardFails) throw new Error('db down');
        h.intentSql = sql;
        h.intentValues = values;
        return h.uncertain ? [{ '?column?': 1 }] : [];
      }
      throw new Error(`unexpected query ${sql}`);
    },
  }),
}));
vi.mock('@/lib/billing/suspension', () => ({ isSuspended: async () => h.suspended }));
vi.mock('@/lib/ai/holding-message', () => ({ resolveHoldingMessage: h.resolveHoldingMessage }));
vi.mock('@/lib/notifications/failure-alerts', () => ({ notifyFlowFailed: h.notifyFlowFailed }));
vi.mock('../channel-send', () => ({ flowSend: h.flowSend }));
vi.mock('./run', () => ({ logEvent: h.logEvent }));

import { handleFailedRun, holdingIntentKey, RUN_INTENT_PREFIXES, sendHoldingOnce } from './failure';

const account = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const conversationId = '33333333-3333-4333-8333-333333333333';
const contactId = '44444444-4444-4444-8444-444444444444';
const flowId = '55555555-5555-4555-8555-555555555555';
const userId = '66666666-6666-4666-8666-666666666666';
const HOLDING = 'Custom holding text for this workspace';

const row = (patch: Record<string, unknown> = {}) => ({
  id: runId, account_id: account, flow_id: flowId, contact_id: contactId, conversation_id: conversationId,
  user_id: userId, run_kind: 'chat', vars: {}, ...patch,
});

function fakeDb() {
  return {
    from: (table: string) => ({
      update: (values: Record<string, unknown>) => {
        const filters: [string, unknown][] = [];
        const chain = {
          eq: (col: string, val: unknown) => { filters.push([col, val]); return chain; },
          select: async () => {
            h.order.push(`update:${table}`);
            h.updates.push({ values, filters });
            return h.updateError ? { data: null, error: h.updateError } : { data: [{ id: conversationId }], error: null };
          },
        };
        return chain;
      },
    }),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h, { order: [], conversation: { channel: 'whatsapp' }, suspended: false, lastCustomerAt: new Date(Date.now() - 60_000),
    uncertain: false, guardFails: false, intentSql: '', intentValues: [], updates: [], updateError: null });
  h.resolveHoldingMessage.mockResolvedValue(HOLDING);
  h.flowSend.mockImplementation(async () => { h.order.push('send'); return { whatsapp_message_id: 'wamid.1' }; });
  h.notifyFlowFailed.mockImplementation(async () => { h.order.push('alert'); });
  h.logEvent.mockImplementation(async () => { h.order.push('event'); });
});

describe('handleFailedRun', () => {
  it('sends the holding message once, then hands the chat over, logs and alerts, in that order', async () => {
    await handleFailedRun(fakeDb(), row(), 'send_failed');
    expect(h.order).toEqual(['send', 'update:conversations', 'event', 'alert']);
    expect(h.flowSend).toHaveBeenCalledWith({ account_id: account, conversation_id: conversationId, id: runId }, holdingIntentKey(runId), {
      kind: 'text', args: { accountId: account, userId, conversationId, contactId, text: HOLDING },
    });
    expect(holdingIntentKey(runId)).toBe(`flow-failed:${runId}`);
    expect(h.updates[0].values).toMatchObject({ status: 'pending', bot_paused: true });
    expect(h.updates[0].filters).toEqual([['account_id', account], ['id', conversationId]]);
    expect(h.logEvent).toHaveBeenCalledWith(expect.anything(), runId, 'handoff', null, { reason: 'run_failed', holding_message: 'sent' });
    expect(h.notifyFlowFailed).toHaveBeenCalledWith({ accountId: account, flowId, reason: 'send_failed', handedOff: true });
  });

  it('checks for unknown outcomes on every intent prefix of this run only', async () => {
    await sendHoldingOnce({ accountId: account, runId, userId, conversationId, contactId });
    expect(h.intentSql).toContain("status IN ('unknown','dispatching')");
    // The LIKE list is a nested Prisma.Sql fragment: read its bound values and text.
    const fragment = h.intentValues.find((v): v is { sql: string; values: unknown[] } => !!v && typeof v === 'object' && 'values' in v);
    expect(h.intentValues[0]).toBe(account);
    expect(fragment?.sql).toContain('idempotency_key LIKE');
    expect(fragment?.values).toEqual(['flow', 'flow-ai', 'flow-ai-goal', 'flow-fallback', 'flow-date', 'flow-replay']
      .map((p) => `${account}:${p}:${runId}:%`));
  });

  it('knows every flow-* intent key family in the flow and AI sources', () => {
    // A new `flow-<x>:${...}` key must be listed as a customer send (RUN_INTENT_PREFIXES) or here.
    const NOT_RUN_SENDS = new Set([
      'flow-failed', // the holding message itself
      'flow-api', // an HTTP call to the member's own API, not a customer message
      'flow-timer', 'flow-notice', 'flow-contact-event', 'flow-message-event', 'flow-date-sweep', // job keys
      'flow-file', // the lock and the limit of a loaded flow file (A06 127)
    ]);
    const root = path.resolve(__dirname, '../../..');
    const families = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
          for (const m of readFileSync(full, 'utf8').matchAll(/`(flow(?:-[a-z]+)*):\$\{/g)) families.add(m[1]);
      }
    };
    walk(path.join(root, 'lib/flows'));
    walk(path.join(root, 'lib/ai'));
    expect(families).toContain('flow-ai-goal');
    const unknown = [...families].filter((f) => !(RUN_INTENT_PREFIXES as readonly string[]).includes(f) && !NOT_RUN_SENDS.has(f));
    expect(unknown).toEqual([]);
  });

  it('skips the message and the hand-off when the customer has not written inside the window, and still alerts', async () => {
    h.lastCustomerAt = new Date(Date.now() - 25 * 3600_000);
    await handleFailedRun(fakeDb(), row(), 'send_failed');
    h.lastCustomerAt = null;
    await handleFailedRun(fakeDb(), row(), 'send_failed');
    expect(h.flowSend).not.toHaveBeenCalled();
    expect(h.updates).toHaveLength(0);
    expect(h.logEvent).not.toHaveBeenCalled();
    expect(h.order).toEqual(['alert', 'alert']);
    expect(h.notifyFlowFailed.mock.calls.map((c) => c[0].handedOff)).toEqual([false, false]);
  });

  it('claims no intent when the bot is paused or the workspace is suspended, and still hands over', async () => {
    h.conversation = { channel: 'whatsapp', bot_paused: true, bot_paused_until: null };
    await handleFailedRun(fakeDb(), row(), 'api_request_failed');
    h.conversation = { channel: 'whatsapp', bot_paused: true, bot_paused_until: new Date(Date.now() - 60_000) };
    h.suspended = true;
    await handleFailedRun(fakeDb(), row(), 'api_request_failed');
    expect(h.flowSend).not.toHaveBeenCalled();
    expect(h.logEvent.mock.calls.map((c) => c[4].holding_message)).toEqual(['bot_paused', 'workspace_suspended']);
    expect(h.updates).toHaveLength(2);
    // An expired timed pause is not a pause.
    h.suspended = false;
    expect(await sendHoldingOnce({ accountId: account, runId, userId, conversationId, contactId })).toBe('sent');
  });

  it('never stacks a message on a send with an unknown outcome, or when the check itself fails', async () => {
    h.uncertain = true;
    await handleFailedRun(fakeDb(), row(), 'payment_link_send_failed');
    h.uncertain = false;
    h.guardFails = true;
    await handleFailedRun(fakeDb(), row(), 'send_failed');
    expect(h.flowSend).not.toHaveBeenCalled();
    expect(h.logEvent.mock.calls.map((c) => c[4].holding_message)).toEqual(['send_uncertain', 'send_uncertain']);
    expect(h.updates).toHaveLength(2);
  });

  it('reports a pause that lands after the check and a failed send without throwing or retrying', async () => {
    h.flowSend.mockRejectedValueOnce(new BotRepliesPausedError());
    await handleFailedRun(fakeDb(), row(), 'send_failed');
    h.flowSend.mockRejectedValueOnce(new UncertainDispatchError());
    await handleFailedRun(fakeDb(), row(), 'send_failed');
    expect(h.flowSend).toHaveBeenCalledTimes(2);
    expect(h.logEvent.mock.calls.map((c) => c[4].holding_message)).toEqual(['bot_paused', 'send_failed']);
    expect(h.notifyFlowFailed).toHaveBeenCalledTimes(2);
  });

  it('only alerts for an event run or a run without a conversation', async () => {
    await handleFailedRun(fakeDb(), row({ run_kind: 'event' }), 'api_request_failed');
    await handleFailedRun(fakeDb(), row({ conversation_id: null }), 'api_request_failed');
    expect(h.flowSend).not.toHaveBeenCalled();
    expect(h.updates).toHaveLength(0);
    expect(h.logEvent).not.toHaveBeenCalled();
    expect(h.notifyFlowFailed.mock.calls.map((c) => c[0].handedOff)).toEqual([false, false]);
  });

  it('a missing conversation sends nothing and does not count as handed off', async () => {
    h.conversation = null;
    h.updates = [];
    const db = {
      from: () => ({ update: () => { const c = { eq: () => c, select: async () => ({ data: [], error: null }) }; return c; } }),
    } as never;
    await handleFailedRun(db, row(), 'send_failed');
    expect(h.flowSend).not.toHaveBeenCalled();
    expect(h.notifyFlowFailed).toHaveBeenCalledWith(expect.objectContaining({ handedOff: false }));
  });

  it('never throws when everything fails, and logs no message text', async () => {
    h.resolveHoldingMessage.mockRejectedValue(new Error(HOLDING));
    h.logEvent.mockRejectedValue(new Error('event insert failed'));
    h.notifyFlowFailed.mockRejectedValue(new Error('alert failed'));
    h.updateError = { message: 'update failed' };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(handleFailedRun(fakeDb(), row(), 'send_failed')).resolves.toBeUndefined();
    expect(JSON.stringify(log.mock.calls)).not.toContain(HOLDING);
    expect(log).toHaveBeenCalledWith('[flows] failed run handling failed', { runId, error: 'Error' });
    log.mockRestore();
  });

  it('ignores rows without valid ids', async () => {
    await handleFailedRun(fakeDb(), row({ account_id: 'nope' }), 'send_failed');
    expect(h.order).toEqual([]);
  });
});
