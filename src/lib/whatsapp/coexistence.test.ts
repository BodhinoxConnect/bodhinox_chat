// Batch 7: WhatsApp Business app coexistence. The connect path (no /register, the
// sync job queued with the connected state, idempotent), the one-time sync job as
// an outbound intent (never resent after an unclear outcome), the switch, and the
// message content mapping. The database is mocked here; coexistence.integration.test.ts
// covers the real one (RLS, tenancy, no actions or notifications).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = {
  id: string; account_id: string; user_id: string; phone_number_id: string; waba_id: string | null; access_token: string;
  display_name: string | null; quality_rating: string | null; status: string; is_default: boolean;
  registered_at: Date | null; subscribed_apps_at: Date | null; connected_at: Date | null; last_registration_error: string | null;
  coexistence_onboarded_at?: Date | null; coexistence_contacts_sync?: string | null; coexistence_history_sync?: string | null;
  coexistence_contacts_request_id?: string | null; coexistence_history_request_id?: string | null;
};
const h = vi.hoisted(() => ({
  rows: [] as Row[],
  owner: null as string | null,
  exchange: vi.fn(),
  verify: vi.fn(),
  list: vi.fn(),
  coexistence: vi.fn(),
  subscribe: vi.fn(),
  register: vi.fn(),
  smb: vi.fn(),
  jobs: [] as unknown[][],
  audits: [] as unknown[][],
}));

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

const pick = (r: Row, select?: Record<string, boolean>) =>
  select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k as keyof Row] ?? null])) : r;
const matches = (r: Row, where: Record<string, unknown>) =>
  Object.entries(where).every(([k, v]) => (r[k as keyof Row] ?? null) === v);
const tx = {
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (sql.includes('INSERT INTO jobs')) h.jobs.push(values);
    else if (sql.includes('INSERT INTO audit_logs')) h.audits.push(values);
    else throw new Error(`unexpected SQL ${sql}`);
    return 1;
  },
  whatsapp_config: {
    findFirst: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
      const r = h.rows.find((row) => matches(row, where));
      return r ? pick(r, select) : null;
    },
    findFirstOrThrow: async (args: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
      const r = await tx.whatsapp_config.findFirst(args);
      if (!r) throw new Error('not found');
      return r;
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = h.rows.filter((row) => matches(row, where));
      hit.forEach((row) => Object.assign(row, data));
      return { count: hit.length };
    },
    create: async ({ data }: { data: Partial<Row> }) => {
      const row: Row = {
        id: `cfg-${h.rows.length + 1}`, is_default: true, registered_at: null, subscribed_apps_at: null, connected_at: null,
        last_registration_error: null, display_name: null, quality_rating: null, waba_id: null, status: 'disconnected', ...data,
      } as Row;
      h.rows.push(row);
      return { id: row.id };
    },
  },
};

vi.mock('@/lib/db/tenant', () => ({ withTenant: (_t: unknown, op: (t: typeof tx) => unknown) => op(tx) }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/billing/limits', () => ({ requireWhatsAppNumberRoom: async () => {} }));
vi.mock('@/lib/channels/workspace', () => ({ ensureChannelEnabled: async () => {} }));
vi.mock('@/lib/repositories/routing', () => ({ resolveWhatsAppAccount: async () => h.owner, wabaHeldElsewhere: async () => false, isWabaHeldElsewhereError: () => false }));
vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: (v: string) => `enc(${v})`,
  decrypt: (v: string) => v.replace(/^enc\((.*)\)$/, '$1'),
}));
vi.mock('@/lib/whatsapp/forms/keys', () => ({ reuploadFormsKey: async () => 'uploaded' }));
vi.mock('@/lib/whatsapp/meta-api', async (orig) => {
  const actual = await orig<typeof import('./meta-api')>();
  return {
    MetaApiError: actual.MetaApiError,
    exchangeEmbeddedSignupCode: h.exchange,
    verifyPhoneNumber: h.verify,
    listWabaPhoneNumbers: h.list,
    getPhoneNumberCoexistence: h.coexistence,
    subscribeWabaToApp: h.subscribe,
    registerPhoneNumber: h.register,
    requestSmbAppDataSync: h.smb,
  };
});

import { connectCoexistenceSignup, connectEmbeddedSignup } from './embedded-signup-connect';
import { coexistencePublicEnabled, embeddedSignupExtras, EMBEDDED_SIGNUP_EXTRAS, parseCoexistenceSignupRequest } from './embedded-signup';
import { COEXISTENCE_SYNC_JOB, coexistenceEnabled, runCoexistenceSync } from './coexistence-sync';
import { coexistenceContent, isCoexistenceWebhookField } from './coexistence-webhooks';
import { MetaApiError } from './meta-api';

const tenant = { accountId: ACCOUNT, userId: USER, role: 'admin' as const };
const input = { code: 'the-code', waba_id: '555', phone_number_id: '777' };

beforeEach(() => {
  h.rows = [];
  h.owner = null;
  h.jobs = [];
  h.audits = [];
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', '1234');
  vi.stubEnv('NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID', '5678');
  vi.stubEnv('META_APP_SECRET', 'test-only-secret');
  vi.stubEnv('WHATSAPP_COEXISTENCE_ENABLED', 'true');
  h.exchange.mockResolvedValue({ accessToken: 'test-only-token' });
  h.verify.mockResolvedValue({ id: '777', display_phone_number: '+1', verified_name: 'Biz' });
  h.list.mockResolvedValue([{ id: '777' }, { id: '778' }]);
  h.coexistence.mockImplementation(async ({ phoneNumberId }: { phoneNumberId: string }) => ({ isOnBizApp: phoneNumberId === '777', platformType: 'CLOUD_API' }));
  h.subscribe.mockResolvedValue(undefined);
  h.register.mockResolvedValue({ success: true, alreadyRegistered: false });
  h.smb.mockResolvedValue({ requestId: 'req-1' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the switch', () => {
  it('is off unless set to true exactly, on both sides', () => {
    expect(coexistenceEnabled({})).toBe(false);
    expect(coexistenceEnabled({ WHATSAPP_COEXISTENCE_ENABLED: '1' })).toBe(false);
    expect(coexistenceEnabled({ WHATSAPP_COEXISTENCE_ENABLED: 'true' })).toBe(true);
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_COEXISTENCE_ENABLED', '');
    expect(coexistencePublicEnabled()).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_COEXISTENCE_ENABLED', 'true');
    expect(coexistencePublicEnabled()).toBe(true);
  });

  it('keeps the popup exactly as before when off, and offers the WhatsApp Business app path when on', () => {
    expect(embeddedSignupExtras(false)).toBe(EMBEDDED_SIGNUP_EXTRAS);
    expect(embeddedSignupExtras(false)).toEqual({ version: 'v5', features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }] });
    expect(embeddedSignupExtras(true)).toEqual({ version: 'v5', features: [{ name: 'whatsapp_business_app_onboarding', enabled: true }] });
  });

  it('refuses a WhatsApp Business app connect while the server switch is off, before spending the code', async () => {
    vi.stubEnv('WHATSAPP_COEXISTENCE_ENABLED', '');
    const result = await connectCoexistenceSignup(tenant, input);
    expect(result).toMatchObject({ ok: false, status: 403, code: 'coexistenceDisabled' });
    expect(h.exchange).not.toHaveBeenCalled();
    expect(h.rows).toEqual([]);
    expect(h.jobs).toEqual([]);
    // Audited like every attempt.
    expect(String(h.audits[0][2])).toBe('whatsapp_number.embedded_signup_failed');
    expect(JSON.parse(String(h.audits[0][4]))).toMatchObject({ attempt: 'coexistence', code: 'coexistenceDisabled' });
  });
});

describe('parseCoexistenceSignupRequest', () => {
  it('needs the biz_app marker, a code and a WABA; the number is optional', () => {
    expect(parseCoexistenceSignupRequest({ onboarding: 'biz_app', code: 'c', waba_id: '1', phone_number_id: '2' })).toEqual({ code: 'c', waba_id: '1', phone_number_id: '2' });
    expect(parseCoexistenceSignupRequest({ onboarding: 'biz_app', code: 'c', waba_id: '1' })).toEqual({ code: 'c', waba_id: '1', phone_number_id: null });
    expect(parseCoexistenceSignupRequest({ code: 'c', waba_id: '1', phone_number_id: '2' })).toBeNull();
    expect(parseCoexistenceSignupRequest({ onboarding: 'biz_app', code: 'a b', waba_id: '1' })).toBeNull();
    expect(parseCoexistenceSignupRequest({ onboarding: 'biz_app', code: 'c', waba_id: '1/2' })).toBeNull();
    expect(parseCoexistenceSignupRequest({ onboarding: 'biz_app', code: 'c', waba_id: '1', phone_number_id: '../x' })).toBeNull();
  });
});

describe('connectCoexistenceSignup', () => {
  it('connects without /register or a PIN and queues the sync job with the connected state', async () => {
    const result = await connectCoexistenceSignup(tenant, input);
    expect(result).toMatchObject({ ok: true, created: true, pin: null, number: { phone_number_id: '777', status: 'connected' } });
    expect(h.register).not.toHaveBeenCalled();
    expect(h.subscribe).toHaveBeenCalledWith({ wabaId: '555', accessToken: 'test-only-token' });
    const row = h.rows[0];
    expect(row).toMatchObject({ status: 'connected', coexistence_contacts_sync: 'pending', coexistence_history_sync: 'pending', access_token: 'enc(test-only-token)' });
    expect(row.coexistence_onboarded_at).toBeInstanceOf(Date);
    expect(row.registered_at).toBeInstanceOf(Date);
    expect(h.jobs).toHaveLength(1);
    expect(h.jobs[0][0]).toBe(COEXISTENCE_SYNC_JOB);
    expect(JSON.parse(String(h.jobs[0][2]))).toEqual({ accountId: ACCOUNT, configId: row.id });
    expect(String(h.jobs[0][3])).toMatch(new RegExp(`^coexistence-sync:${row.id}:\\d+$`));
    expect(JSON.parse(String(h.audits[0][4]))).toEqual({ attempt: 'coexistence', created: true, pin_generated: false });
    // The token never leaves the server.
    expect(JSON.stringify(result)).not.toContain('test-only-token');
  });

  it('is idempotent: a retry after success queues nothing and keeps the sync state', async () => {
    await connectCoexistenceSignup(tenant, input);
    h.rows[0].coexistence_history_sync = 'importing';
    const again = await connectCoexistenceSignup(tenant, { ...input, code: 'code-2' });
    expect(again).toMatchObject({ ok: true, created: false });
    expect(h.jobs).toHaveLength(1);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].coexistence_history_sync).toBe('importing');
    expect(h.subscribe).toHaveBeenCalledTimes(1);
  });

  it('a number removed and connected again is a new onboarding with a new job', async () => {
    await connectCoexistenceSignup(tenant, input);
    Object.assign(h.rows[0], { status: 'disconnected', access_token: '', coexistence_history_sync: 'complete' });
    const again = await connectCoexistenceSignup(tenant, { ...input, code: 'code-2' });
    expect(again).toMatchObject({ ok: true });
    expect(h.jobs).toHaveLength(2);
    expect(h.rows[0].coexistence_history_sync).toBe('pending');
  });

  it("picks the WABA's one number on the app when the popup sent no number", async () => {
    const result = await connectCoexistenceSignup(tenant, { ...input, phone_number_id: null });
    expect(result).toMatchObject({ ok: true, number: { phone_number_id: '777' } });
    expect(h.coexistence).toHaveBeenCalledTimes(2);
  });

  it('refuses when no number, or more than one, is on the WhatsApp Business app', async () => {
    h.coexistence.mockResolvedValue({ isOnBizApp: false, platformType: 'CLOUD_API' });
    expect(await connectCoexistenceSignup(tenant, input)).toMatchObject({ ok: false, status: 400, code: 'notOnBusinessApp' });
    h.coexistence.mockResolvedValue({ isOnBizApp: true, platformType: 'CLOUD_API' });
    expect(await connectCoexistenceSignup(tenant, { ...input, phone_number_id: null })).toMatchObject({ ok: false, code: 'notOnBusinessApp' });
    expect(h.rows).toEqual([]);
    expect(h.jobs).toEqual([]);
  });

  it('refuses a number outside the WABA and a number another workspace holds', async () => {
    expect(await connectCoexistenceSignup(tenant, { ...input, phone_number_id: '999' })).toMatchObject({ ok: false, code: 'wabaMismatch' });
    h.owner = '33333333-3333-4333-8333-333333333333';
    expect(await connectCoexistenceSignup(tenant, input)).toMatchObject({ ok: false, status: 409, code: 'numberLinkedElsewhere' });
    expect(h.rows).toEqual([]);
  });

  it('a failed subscribe leaves the row disconnected with no job; the retry finishes it', async () => {
    h.subscribe.mockRejectedValueOnce(new MetaApiError('down', { httpStatus: 500, code: 1 }));
    expect(await connectCoexistenceSignup(tenant, input)).toMatchObject({ ok: false, code: 'subscribeFailed' });
    expect(h.rows[0]).toMatchObject({ status: 'disconnected' });
    expect(h.rows[0].coexistence_onboarded_at ?? null).toBeNull();
    expect(h.jobs).toEqual([]);
    expect(await connectCoexistenceSignup(tenant, { ...input, code: 'code-2' })).toMatchObject({ ok: true });
    expect(h.jobs).toHaveLength(1);
  });

  it('the ordinary connect is unchanged: it still registers', async () => {
    const result = await connectEmbeddedSignup(tenant, input);
    expect(result).toMatchObject({ ok: true });
    expect(h.register).toHaveBeenCalledTimes(1);
    expect(h.jobs).toEqual([]);
    expect(h.rows[0].coexistence_onboarded_at ?? null).toBeNull();
  });
});

describe('runCoexistenceSync (one-time requests as outbound intents)', () => {
  const CONFIG = '44444444-4444-4444-8444-444444444444';
  const seedRow = (over: Partial<Row> = {}) => {
    h.rows.push({
      id: CONFIG, account_id: ACCOUNT, user_id: USER, phone_number_id: '777', waba_id: '555', access_token: 'enc(test-only-token)',
      display_name: null, quality_rating: null, status: 'connected', is_default: true, registered_at: new Date(), subscribed_apps_at: new Date(),
      connected_at: new Date(), last_registration_error: null, coexistence_onboarded_at: new Date(),
      coexistence_contacts_sync: 'pending', coexistence_history_sync: 'pending', coexistence_contacts_request_id: null, coexistence_history_request_id: null,
      ...over,
    });
  };
  const payload = { accountId: ACCOUNT, configId: CONFIG };

  it('asks for contacts, then history, and records Meta\'s request ids', async () => {
    seedRow();
    h.smb.mockResolvedValueOnce({ requestId: 'req-contacts' }).mockResolvedValueOnce({ requestId: 'req-history' });
    expect(await runCoexistenceSync(ACCOUNT, payload)).toEqual({ status: 'ran', contacts: 'requested', history: 'requested' });
    expect(h.smb.mock.calls.map((c) => c[0].syncType)).toEqual(['smb_app_state_sync', 'history']);
    expect(h.smb.mock.calls[0][0]).toMatchObject({ phoneNumberId: '777', accessToken: 'test-only-token' });
    expect(h.rows[0]).toMatchObject({ coexistence_contacts_sync: 'requested', coexistence_contacts_request_id: 'req-contacts',
      coexistence_history_sync: 'requested', coexistence_history_request_id: 'req-history' });
  });

  it('never asks twice: a replayed job sends nothing', async () => {
    seedRow();
    await runCoexistenceSync(ACCOUNT, payload);
    await runCoexistenceSync(ACCOUNT, payload);
    expect(h.smb).toHaveBeenCalledTimes(2);
  });

  it('marks an interrupted request uncertain instead of sending it again', async () => {
    seedRow({ coexistence_contacts_sync: 'dispatching' });
    expect(await runCoexistenceSync(ACCOUNT, payload)).toEqual({ status: 'ran', contacts: 'uncertain', history: 'requested' });
    expect(h.smb).toHaveBeenCalledTimes(1);
    expect(h.smb.mock.calls[0][0].syncType).toBe('history');
    expect(h.rows[0].coexistence_contacts_sync).toBe('uncertain');
  });

  it('a refusal is failed; a timeout or 5xx is uncertain; neither is retried', async () => {
    seedRow();
    h.smb.mockRejectedValueOnce(new MetaApiError('bad', { httpStatus: 400, code: 100 }))
      .mockRejectedValueOnce(new Error('timeout'));
    expect(await runCoexistenceSync(ACCOUNT, payload)).toEqual({ status: 'ran', contacts: 'failed', history: 'uncertain' });
    await runCoexistenceSync(ACCOUNT, payload);
    expect(h.smb).toHaveBeenCalledTimes(2);
    // Logs carry Meta's code only.
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain('test-only-token');
  });

  it('does nothing for a number that is gone, disconnected, or not a coexistence number', async () => {
    expect(await runCoexistenceSync(ACCOUNT, payload)).toEqual({ status: 'skipped' });
    seedRow({ status: 'disconnected', access_token: '' });
    expect(await runCoexistenceSync(ACCOUNT, payload)).toEqual({ status: 'skipped' });
    h.rows = [];
    seedRow({ coexistence_onboarded_at: null });
    expect(await runCoexistenceSync(ACCOUNT, payload)).toEqual({ status: 'skipped' });
    expect(h.smb).not.toHaveBeenCalled();
  });

  it('refuses a payload for another workspace', async () => {
    await expect(runCoexistenceSync(ACCOUNT, { ...payload, accountId: '55555555-5555-4555-8555-555555555555' })).rejects.toThrow(/tenant mismatch/);
  });
});

describe('coexistence webhook content', () => {
  it('routes only the three coexistence fields', () => {
    for (const f of ['smb_app_state_sync', 'history', 'smb_message_echoes']) expect(isCoexistenceWebhookField(f)).toBe(true);
    for (const f of ['messages', 'account_update', 'message_template_status_update']) expect(isCoexistenceWebhookField(f)).toBe(false);
  });

  it('stores a contact card only while INBOX_WHATSAPP_EXTRAS_ENABLED is on (A02)', () => {
    const message = { type: 'contacts', contacts: [{ name: { formatted_name: 'Asha' }, phones: [{ phone: '+91 98765' }] }] };
    expect(coexistenceContent(message)).toBeNull();
    vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', 'true');
    expect(coexistenceContent(message)).toEqual({ contentType: 'interactive', contentText: 'Asha', mediaUrl: null, mediaType: null,
      interactivePayload: { contacts: [{ name: 'Asha', phones: [{ phone: '+91 98765' }] }] } });
    vi.unstubAllEnvs();
  });

  it('maps message types to what the Inbox stores, and skips what it does not show', () => {
    expect(coexistenceContent({ type: 'text', text: { body: 'Hi' } })).toEqual({ contentType: 'text', contentText: 'Hi', mediaUrl: null, mediaType: null });
    expect(coexistenceContent({ type: 'image', image: { id: '2423', caption: 'Plant', mime_type: 'image/jpeg' } }))
      .toEqual({ contentType: 'image', contentText: 'Plant', mediaUrl: '/api/whatsapp/media/2423', mediaType: 'image/jpeg' });
    expect(coexistenceContent({ type: 'sticker', sticker: { id: '1' } })).toMatchObject({ contentType: 'image' });
    expect(coexistenceContent({ type: 'document', document: { id: '../x', filename: 'a.pdf' } })).toMatchObject({ mediaUrl: null, contentText: 'a.pdf' });
    expect(coexistenceContent({ type: 'media_placeholder' })).toEqual({ contentType: 'document', contentText: null, mediaUrl: null, mediaType: null });
    expect(coexistenceContent({ type: 'location', location: { name: 'Shop', address: 'Main St' } })).toMatchObject({ contentType: 'location', contentText: 'Shop, Main St' });
    expect(coexistenceContent({ type: 'reaction', reaction: { emoji: 'x' } })).toBeNull();
    expect(coexistenceContent({ type: 'revoke' })).toBeNull();
    expect(coexistenceContent({})).toBeNull();
    expect(coexistenceContent({ type: 'text', text: { body: 'x'.repeat(5000) } })?.contentText).toHaveLength(4096);
  });
});
