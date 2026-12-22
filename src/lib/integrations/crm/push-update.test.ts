import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import type { CrmConnectionStatus, CrmProvider } from './providers';
import { CrmError } from './types';

const h = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>, writes: [] as { sql: string; values: unknown[] }[], paused: null as string | null,
  log: vi.fn(), close: vi.fn(), update: vi.fn(), dispatch: vi.fn(), queue: vi.fn(),
}));
vi.mock('./connection', () => ({
  crmWorkerTx: async (_account: string, work: (tx: unknown) => unknown) => work({
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      return h.rows[['crm_connections', 'crm_record_links', 'contact_custom_values', 'contacts', 'outbound_intents'].find((name) => sql.includes(`FROM ${name}`))!] ?? [];
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { h.writes.push({ sql: strings.join('?'), values }); return 1; },
  }),
  withCrmSession: async (_a: string, _c: string, work: (adapter: unknown, session: unknown) => unknown) => work({ updateRecord: h.update }, {}),
}));
vi.mock('./log', () => ({ writeCrmLog: h.log, closeCrmLog: h.close }));
vi.mock('./sync-queue', () => ({ queueCrmSyncTx: h.queue }));
vi.mock('@/lib/billing/suspension', () => ({ suspensionReason: async () => h.paused }));
vi.mock('@/lib/jobs/dispatch', async (original) => ({ ...(await original<typeof import('@/lib/jobs/dispatch')>()), dispatchOnce: h.dispatch }));

import { hashCrmValues } from './field-map';
import { contactUpdateIntent, pushContactUpdate } from './push-update';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', CONNECTION = '22222222-2222-4222-8222-222222222222', CONTACT = '33333333-3333-4333-8333-333333333333';
const LINK = '44444444-4444-4444-8444-444444444444';
const run = (over: { status?: CrmConnectionStatus; provider?: CrmProvider; attempts?: number } = {}) => pushContactUpdate({ accountId: ACCOUNT, connectionId: CONNECTION,
  contactId: CONTACT, provider: over.provider ?? 'hubspot', status: over.status ?? 'active', turn: { attempts: over.attempts ?? 1, maxAttempts: 5 } });
const NOW = { firstname: 'Asha', lastname: 'Rao', phone: '+919876543210', email: 'new@shop.example', city: 'Pune' };
const pushed = (values: Record<string, string>) => hashCrmValues(LINK, values);
const link = (over: object = {}) => ({ id: LINK, external_object: 'contact', external_id: '501', origin: 'found', pushed_hashes: pushed({ ...NOW, email: 'old@shop.example' }), push_seq: 3, ...over });
const contact = (over: object = {}) => ({ name: 'Asha Rao', email: 'new@shop.example', company: null, city: 'Pune', phone: '098765 43210', digits: '919876543210', ...over });
const saved = () => h.writes.filter((w) => w.sql.includes('push_seq=push_seq + 1'));

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  h.paused = null;
  h.writes = [];
  h.rows = { crm_connections: [{ push_contact_changes: true, field_map: [] }], crm_record_links: [link()], contacts: [contact()], outbound_intents: [] };
  h.dispatch.mockImplementation(async (_a: string, _k: string, send: () => Promise<unknown>) => send());
  h.update.mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('pushContactUpdate (left-b)', () => {
  it('sends the changed field under the numbered key and remembers it', async () => {
    await run();
    expect(h.dispatch).toHaveBeenCalledWith(ACCOUNT, contactUpdateIntent(CONNECTION, CONTACT, 3), expect.any(Function), { retryRejected: true });
    expect(h.update).toHaveBeenCalledWith({}, 'contact', '501', { email: 'new@shop.example' });
    expect(JSON.parse(saved()[0].values[0] as string)).toEqual(pushed(NOW));
    expect(h.queue).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'contact_update', dedupeKey: `contact_update:${CONTACT}` }), 'done', 'updated', '501');
  });
  it('checks in order: gone, sign-in, paused, turned off, an open update', async () => {
    h.rows.outbound_intents = [{ status: 'unknown' }];
    await expect(run()).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'unknown', 'outcome_unknown');
    h.rows.crm_connections = [{ push_contact_changes: false, field_map: [] }];
    await run();
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'skipped', 'turned_off');
    h.paused = 'billing';
    await run();
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'skipped', 'workspace_paused');
    await run({ status: 'token_invalid' });
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'failed', 'reconnect_needed');
    h.rows.crm_record_links = [];
    await run({ status: 'token_invalid' });
    expect(h.close).toHaveBeenCalledWith(expect.anything(), 'contact_gone');
    expect(h.dispatch).not.toHaveBeenCalled();
  });
  it('an accepted update is settled without a call; what still differs is queued once under the next number', async () => {
    h.rows.outbound_intents = [{ status: 'accepted', result: { sent: pushed({ email: 'between@shop.example' }) } }];
    await run();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(JSON.parse(saved()[0].values[0] as string)).toEqual(pushed({ ...NOW, email: 'between@shop.example' }));
    expect(h.queue).toHaveBeenCalledTimes(1);
    expect(h.queue.mock.calls[0][1]).toMatchObject({ kind: 'contact_update', dedupeKey: `crm:${CONNECTION}:contact_update:${CONTACT}:s4` });
    // The same values: nothing more to send. An admin's "It was sent" does not say what was sent.
    h.queue.mockClear();
    h.rows.outbound_intents = [{ status: 'accepted', result: { sent: pushed({ email: NOW.email }) } }];
    await run();
    expect(h.queue).not.toHaveBeenCalled();
    h.rows.outbound_intents = [{ status: 'accepted', result: {} }];
    await run();
    expect(h.queue).toHaveBeenCalledTimes(1);
  });
  it.each([' ', '098765 43210', '+91 98765 43210'])('without a real name (%j) it never writes the phone number over the name', async (name) => {
    h.rows.crm_record_links = [link({ origin: 'created' })];
    h.rows.contacts = [contact({ name })];
    await run();
    expect(h.update.mock.calls[0][3]).toEqual({ email: 'new@shop.example' });
    // What the CRM holds as the name stays remembered.
    expect(JSON.parse(saved()[0].values[0] as string)).toEqual(pushed(NOW));
  });
  it('a record the CRM already had keeps its name', async () => {
    h.rows.contacts = [contact({ name: 'asha shop 24x7' })];
    await run();
    expect(h.update.mock.calls[0][3]).toEqual({ email: 'new@shop.example' });
  });
  it('a name that lost its last name is not mixed with the old one', async () => {
    h.rows.crm_record_links = [link({ origin: 'created' })];
    h.rows.contacts = [contact({ name: 'Anita' })];
    await run();
    expect(h.update.mock.calls[0][3]).toEqual({ email: 'new@shop.example' });
    expect(JSON.parse(saved()[0].values[0] as string)).toEqual(pushed(NOW));
  });
  it('before the call the fields it sends are marked open, so an unclear update leaves nothing it could wrongly match', async () => {
    h.update.mockImplementation(async () => {
      expect(h.writes.map((w) => w.values[0])).toEqual([JSON.stringify({ email: '' })]);
    });
    await run();
    expect(h.update).toHaveBeenCalledTimes(1);
  });
  it('both halves of a name go together, and a CRM that insists on a last name gets a single name there', async () => {
    h.rows.crm_record_links = [link({ origin: 'created', pushed_hashes: pushed({ ...NOW, lastname: 'Devi' }) })];
    await run();
    expect(h.update.mock.calls[0][3]).toEqual({ firstname: 'Asha', lastname: 'Rao' });
    const core = { First_Name: '+919876543210', Mobile: '+919876543210', Email: 'new@shop.example', City: 'Pune' };
    h.rows.contacts = [contact({ name: 'Asha' })];
    h.rows.crm_record_links = [link({ external_object: 'leads', origin: 'created', pushed_hashes: pushed(core) })];
    await run({ provider: 'zoho' });
    expect(h.update.mock.calls[1][3]).toEqual({ Last_Name: 'Asha' });
    // What is remembered is our own first name.
    expect(JSON.parse(saved()[1].values[0] as string)).toEqual(pushed({ ...core, First_Name: 'Asha' }));
  });
  it('is tried again while the CRM is busy, and says so after the last attempt', async () => {
    h.update.mockRejectedValue(new CrmError('rate_limited', 'rate_limited'));
    await expect(run()).rejects.toMatchObject({ kind: 'rate_limited' });
    await run({ attempts: 5 });
    expect(h.log).toHaveBeenLastCalledWith(expect.anything(), 'failed', 'rate_limited');
    expect(saved()).toEqual([]);
  });
});
