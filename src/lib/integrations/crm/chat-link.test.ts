import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { CrmError } from './types';

const h = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  paused: null as string | null,
  log: vi.fn(),
  close: vi.fn(),
  update: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock('./connection', () => ({
  crmWorkerTx: async (_account: string, work: (tx: unknown) => unknown) => work({
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      const table = ['crm_connections', 'crm_record_links', 'contacts', 'outbound_intents'].find((name) => sql.includes(`FROM ${name}`))!;
      return h.rows[table] ?? [];
    },
  }),
  withCrmSession: async (_a: string, _c: string, work: (adapter: unknown, session: unknown) => unknown) => work({ updateRecord: h.update }, { connectionId: 'c' }),
}));
vi.mock('./log', () => ({ writeCrmLog: h.log, closeCrmLog: h.close }));
vi.mock('@/lib/billing/suspension', () => ({ suspensionReason: async () => h.paused }));
vi.mock('@/lib/jobs/dispatch', async (original) => ({ ...(await original<typeof import('@/lib/jobs/dispatch')>()), dispatchOnce: h.dispatch }));

import { chatLinkIntent, writeChatLink } from './chat-link';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONNECTION = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const DIGITS = '919876543210';
const run = (attempts = 1) => writeChatLink({ accountId: ACCOUNT, connectionId: CONNECTION, contactId: CONTACT, provider: 'hubspot', status: 'active',
  turn: { attempts, maxAttempts: 5 } });
const lines: unknown[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  lines.length = 0;
  for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
  vi.stubEnv('APP_URL', 'https://app.test');
  h.paused = null;
  h.rows = {
    crm_connections: [{ chat_link_field: 'bodhinox_chat' }],
    crm_record_links: [{ external_object: 'contact', external_id: '501' }],
    contacts: [{ digits: DIGITS }],
    outbound_intents: [],
  };
  // Like dispatchOnce: the send's own error comes back as is, a NotDispatchedError marks a definite no.
  h.dispatch.mockImplementation(async (_a: string, _k: string, send: () => Promise<unknown>) => send());
  h.update.mockResolvedValue(undefined);
});
afterEach(() => {
  const text = JSON.stringify([lines, h.log.mock.calls, h.close.mock.calls]);
  expect(text).not.toContain(DIGITS);
  expect(text).not.toContain('inbox/open');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('writeChatLink (v2.1-k)', () => {
  it('writes the link once through one send intent', async () => {
    await run();
    expect(h.dispatch).toHaveBeenCalledWith(ACCOUNT, chatLinkIntent(CONNECTION, CONTACT), expect.any(Function), { retryRejected: true });
    expect(h.update).toHaveBeenCalledWith({ connectionId: 'c' }, 'contact', '501', { bodhinox_chat: `https://app.test/inbox/open?phone=${DIGITS}` });
    expect(h.log).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'chat_link', dedupeKey: `chat_link:${CONTACT}` }), 'done', 'link_written', '501');
  });
  it('a cleared field is skipped as turned off', async () => {
    h.rows.crm_connections = [{ chat_link_field: null }];
    await run();
    expect(h.log).toHaveBeenCalledWith(expect.anything(), 'skipped', 'turned_off');
    expect(h.dispatch).not.toHaveBeenCalled();
  });
  it('no link row closes the log; no phone, a paused workspace and a broken connection are logged', async () => {
    h.rows.crm_record_links = [];
    await run();
    expect(h.close).toHaveBeenCalledWith(expect.anything(), 'contact_gone');
    h.rows.crm_record_links = [{ external_object: 'contact', external_id: '501' }];
    // No number, a number in local format (trunk zero) and a short code: /inbox/open could never open them, so nothing is written.
    for (const digits of ['', '09876543210', '12345']) {
      h.rows.contacts = [{ digits }];
      await run();
      expect(h.log, digits).toHaveBeenLastCalledWith(expect.anything(), 'skipped', 'no_phone');
    }
    expect(h.dispatch).not.toHaveBeenCalled();
    h.paused = 'billing';
    await run();
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'skipped', 'workspace_paused');
    await writeChatLink({ accountId: ACCOUNT, connectionId: CONNECTION, contactId: CONTACT, provider: 'hubspot', status: 'token_invalid', turn: { attempts: 1, maxAttempts: 5 } });
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'failed', 'reconnect_needed');
    expect(h.update).not.toHaveBeenCalled();
  });
  it('an unclear earlier write is never sent again by itself', async () => {
    for (const status of ['unknown', 'dispatching']) {
      h.rows.outbound_intents = [{ status }];
      await expect(run()).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'unknown', 'outcome_unknown');
    }
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });
  it('an accepted write is done without a call', async () => {
    h.rows.outbound_intents = [{ status: 'accepted' }];
    await run();
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'done', 'link_written', '501');
    expect(h.dispatch).not.toHaveBeenCalled();
  });
  it('a refusal fails with its code', async () => {
    h.update.mockRejectedValue(new CrmError('rejected', 'invalid_value'));
    await run();
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'failed', 'invalid_value');
    h.update.mockRejectedValue(new CrmError('auth', 'unauthorized'));
    await run();
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'failed', 'reconnect_needed');
  });
  it('rate limits and an unavailable CRM are tried again while attempts remain', async () => {
    h.update.mockRejectedValue(new CrmError('rate_limited', 'rate_limited'));
    await expect(run(1)).rejects.toMatchObject({ kind: 'rate_limited' });
    h.update.mockRejectedValue(new CrmError('unavailable', 'token_unavailable'));
    await expect(run(2)).rejects.toMatchObject({ kind: 'unavailable' });
    await run(5);
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'failed', 'unreachable');
  });
  it('an unclear answer is logged unknown and thrown for review', async () => {
    h.dispatch.mockRejectedValue(new UncertainDispatchError());
    await expect(run()).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'unknown', 'outcome_unknown');
  });
});
