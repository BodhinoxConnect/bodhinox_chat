/// <reference types="vite/client" />
// v2.1-j CRM call activities on a real PostgreSQL, with a stand-in for HubSpot behind safeFetch: the call-end trigger on the insert and
// update paths, one activity at most per call, unclear outcomes, retries, the guards, privacy, tenancy, roles and the switch.
// Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { GET as LIST } from '@/app/api/integrations/crm/route';
import { PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { POST as RETRY } from '@/app/api/integrations/crm/[provider]/log/[id]/retry/route';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { handleCrmSyncJob } from './sync';

const ACCESS = `test-access-${randomUUID()}`, REFRESH = `test-refresh-${randomUUID()}`;
const SCOPES = ['crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.owners.read'];
const SDP = `v=0 sdpsecret${randomUUID().slice(0, 8)}`;
type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });

/** The stand-in for HubSpot: it keeps the call properties it was sent. */
const hub = {
  calls: [] as { properties: Record<string, string>; contact: string }[], onCall: null as null | (() => Reply),
  reset() { Object.assign(this, { calls: [], onCall: null }); },
};
async function answer(url: string, init: { body?: string }): Promise<Reply> {
  const path = new URL(url).pathname;
  if (path.endsWith('/token')) return reply(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 1800, hub_id: 4242, scopes: SCOPES });
  if (path.endsWith('/calls')) {
    const body = JSON.parse(init.body ?? '{}');
    if (hub.onCall) return hub.onCall();
    hub.calls.push({ properties: body.properties, contact: body.associations[0].to.id });
    return reply(201, { id: String(8000 + hub.calls.length) });
  }
  return reply(500, {});
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const P = { provider: 'hubspot' };
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });

describe.skipIf(!fixtureDatabaseUrls())('CRM call activities (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;

  const connection = async (t: TenantFixture, over: { status?: string; logCalls?: boolean; links?: boolean } = {}) =>
    (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,token_expires_at,external_account_id,external_label,status,connected_by,
        push_new_contacts,log_calls,call_recording_links)
      VALUES($1,'hubspot',$2,$3,'4242','Shop portal',$4,$5,false,$6,$7) RETURNING id::text AS id`,
    [t.accountId, encrypt(JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH })), new Date(Date.now() + 1_800_000), over.status ?? 'active',
      t.users.owner.userId, over.logCalls ?? true, over.links ?? false]))[0].id;
  /** A new contact with a chat, linked to record 9001 of the connection unless said otherwise. */
  const person = async (t: TenantFixture, connectionId: string | null, linked = true) => {
    const phone = `9197${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const contactId = (await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text AS id',
      [t.accountId, t.users.owner.userId, phone, 'Asha Secretname']))[0].id;
    const conversationId = (await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,last_message_at)
      VALUES($1,$2,$3,'whatsapp',$4,now()) RETURNING id::text AS id`, [t.accountId, t.users.owner.userId, contactId, t.whatsappConfigId]))[0].id;
    if (linked && connectionId) await q("INSERT INTO crm_record_links(account_id,connection_id,contact_id,external_object,external_id,origin) VALUES($1,$2,$3,'contact','9001','found')",
      [t.accountId, connectionId, contactId]);
    return { contactId, conversationId, phone };
  };
  /** As every writer does: the worker role, inside the workspace's tenant. */
  const write = (t: TenantFixture, sql: string, ...params: unknown[]) =>
    withTenant({ accountId: t.accountId, role: 'owner' }, (tx) => tx.$executeRawUnsafe(sql, ...params), getWorkerPrisma());
  const ring = async (t: TenantFixture, who: { contactId: string | null; conversationId: string | null }, status = 'ringing', direction = 'inbound') => {
    const id = randomUUID();
    await write(t, `INSERT INTO whatsapp_calls(id,account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,started_at,last_event_at,sdp_offer)
      VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7::uuid,$8::uuid,now() - interval '3 minutes',now(),$9)`,
    id, t.accountId, t.whatsappConfigId, `wacid.secret.${++serial}.${id}`, direction, status, who.contactId, who.conversationId,
    ['ringing', 'accepted', 'dialing'].includes(status) ? SDP : null);
    return id;
  };
  const answerCall = (t: TenantFixture, id: string) => write(t, `UPDATE whatsapp_calls SET status='accepted', accepted_at=started_at + interval '5 seconds'
    WHERE account_id=$1::uuid AND id=$2::uuid`, t.accountId, id);
  const end = (t: TenantFixture, id: string, status = 'completed', duration: number | null = 125) => write(t, `UPDATE whatsapp_calls SET status=$3, ended_at=now(),
    duration_seconds=$4, sdp_offer=NULL, sdp_answer=NULL WHERE account_id=$1::uuid AND id=$2::uuid`, t.accountId, id, status, duration);
  type Job = { id: string; payload: Record<string, unknown>; dedupe_key: string; lane_key: string; run_later: boolean };
  const jobs = (t: TenantFixture) => q<Job>(`SELECT id::text AS id, payload, dedupe_key, lane_key,
      run_at BETWEEN now() + interval '100 seconds' AND now() + interval '130 seconds' AS run_later
    FROM jobs WHERE tenant_id=$1 AND type='crm.sync' AND payload->>'kind'='call_log' ORDER BY created_at, id`, [t.accountId]);
  const run = (t: TenantFixture, job: Job, attempts = 1) =>
    withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts, maxAttempts: 5 }), job.id);
  const logRows = (t: TenantFixture) => q<{ id: string; kind: string; status: string; code: string | null; external_id: string | null; dedupe_key: string }>(
    "SELECT id::text AS id, kind, status, code, external_id, dedupe_key FROM crm_sync_log WHERE account_id=$1 AND kind='call_log' ORDER BY created_at", [t.accountId]);
  const request = (t: TenantFixture, role: FixtureRole, method: string, path: string, body?: unknown, options = {}) =>
    signedRequest(t.users[role], method, `/api/integrations/crm${path}`, body, options);
  const retry = async (t: TenantFixture, id: string) => RETRY(await request(t, 'admin', 'POST', `/hubspot/log/${id}/retry`), ctx({ ...P, id }));
  /** An answered inbound call that has ended, and its job. */
  const finished = async (t: TenantFixture, conn: string) => {
    const who = await person(t, conn);
    const id = await ring(t, who);
    await answerCall(t, id);
    await end(t, id);
    return { id, who, job: (await jobs(t)).at(-1)! };
  };

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21j' }); }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-secret',
      CRM_HUBSPOT_REDIRECT_URI: '', WHATSAPP_CALLING_ENABLED: 'true', APP_URL: 'https://app.test' }))
      vi.stubEnv(k, v);
    hub.reset();
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='crm.sync'", [accounts]);
    await q("DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[]) AND idempotency_key LIKE '%:crm:%'", [accounts]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('the trigger', () => {
    it('queues one call_log job (ids only, 2 minutes later) in the ending transaction, and nothing after a rollback', async () => {
      const conn = await connection(pair.a);
      const who = await person(pair.a, conn);
      const id = await ring(pair.a, who);
      expect(await jobs(pair.a)).toEqual([]);
      await expect(withTenant({ accountId: pair.a.accountId, role: 'owner' }, async (tx) => {
        await tx.$executeRaw`UPDATE whatsapp_calls SET status='missed', ended_at=now(), sdp_offer=NULL WHERE account_id=${pair.a.accountId}::uuid AND id=${id}::uuid`;
        throw new Error('roll back');
      }, getWorkerPrisma())).rejects.toThrow('roll back');
      expect(await jobs(pair.a)).toEqual([]);
      await answerCall(pair.a, id);
      expect(await jobs(pair.a)).toEqual([]);
      await end(pair.a, id);
      const queued = await jobs(pair.a);
      expect(queued).toHaveLength(1);
      expect(queued[0].payload).toEqual({ connectionId: conn, kind: 'call_log', subjectId: id });
      expect(queued[0]).toMatchObject({ dedupe_key: `crm:${conn}:call_log:${id}`, lane_key: `crm:${conn}`, run_later: true });

      // A call written as missed straight away (the sweep or a webhook insert) queues one too.
      const direct = await ring(pair.a, await person(pair.a, conn), 'missed');
      expect((await jobs(pair.a)).map((j) => j.payload.subjectId)).toEqual([id, direct]);
    });

    it('the first end only: unknown -> completed and a second update queue nothing more', async () => {
      const conn = await connection(pair.a);
      const id = await ring(pair.a, await person(pair.a, conn));
      await end(pair.a, id, 'unknown', null);
      await end(pair.a, id, 'completed', 30);
      await write(pair.a, "UPDATE whatsapp_calls SET status='completed', last_event_at=now() WHERE account_id=$1::uuid AND id=$2::uuid", pair.a.accountId, id);
      expect(await jobs(pair.a)).toHaveLength(1);
    });

    it('queues nothing when off, signed out, not linked, without a contact, or without a CRM; the call still ends', async () => {
      const off = await connection(pair.a, { logCalls: false });
      await end(pair.a, await ring(pair.a, await person(pair.a, off)), 'missed', null);
      await q('DELETE FROM crm_connections WHERE id=$1', [off]);
      const invalid = await connection(pair.a, { status: 'token_invalid' });
      await end(pair.a, await ring(pair.a, await person(pair.a, invalid)), 'missed', null);
      await q('DELETE FROM crm_connections WHERE id=$1', [invalid]);
      const conn = await connection(pair.a);
      await end(pair.a, await ring(pair.a, await person(pair.a, conn, false)), 'missed', null);
      const anonymous = await ring(pair.a, { contactId: null, conversationId: null });
      await end(pair.a, anonymous, 'missed', null);
      const none = await ring(pair.b, await person(pair.b, null));
      await end(pair.b, none, 'missed', null);
      expect(await jobs(pair.a)).toEqual([]);
      expect(await jobs(pair.b)).toEqual([]);
      expect((await q<{ status: string }>('SELECT status FROM whatsapp_calls WHERE id=ANY($1::uuid[])', [[anonymous, none]])).map((r) => r.status)).toEqual(['missed', 'missed']);
    });
  });

  describe('the activity', () => {
    it('posts one call activity to the linked record, never twice', async () => {
      const conn = await connection(pair.a);
      const { id, who, job } = await finished(pair.a, conn);
      await run(pair.a, job);
      await run(pair.a, job);
      expect(hub.calls).toHaveLength(1);
      expect(hub.calls[0].contact).toBe('9001');
      expect(hub.calls[0].properties).toMatchObject({ hs_call_title: 'Incoming WhatsApp call', hs_call_status: 'COMPLETED', hs_call_direction: 'INBOUND',
        hs_call_duration: '125000', hs_call_body: `Outcome: answered<br>Length: 2:05<br>Open the chat: https://app.test/inbox?c=${who.conversationId}` });
      expect(hub.calls[0].properties).not.toHaveProperty('hs_call_recording_url');
      expect(await logRows(pair.a)).toEqual([expect.objectContaining({ status: 'done', code: null, external_id: '9001', dedupe_key: `call_log:${id}` })]);
      expect((await q<{ last_synced_at: Date | null }>('SELECT last_synced_at FROM crm_connections WHERE id=$1', [conn]))[0].last_synced_at).not.toBeNull();

      // The job and the intent purged later: the done row alone keeps it from being posted again.
      await q("DELETE FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%:call_log'", [pair.a.accountId]);
      await run(pair.a, job);
      expect(hub.calls).toHaveLength(1);
    });

    it('a missed inbound call: NO_ANSWER, no length, titled Missed', async () => {
      const conn = await connection(pair.a);
      const id = await ring(pair.a, await person(pair.a, conn));
      await end(pair.a, id, 'missed', null);
      await run(pair.a, (await jobs(pair.a))[0]);
      expect(hub.calls[0].properties).toMatchObject({ hs_call_status: 'NO_ANSWER', hs_call_duration: '0', hs_call_title: 'Missed WhatsApp call' });
      expect(hub.calls[0].properties.hs_call_body).toMatch(/^Outcome: missed<br>Open the chat: /);
    });

    it('adds the recording line only with the option on and a recording ready', async () => {
      const conn = await connection(pair.a, { links: true });
      const who = await person(pair.a, conn);
      const withRecording = await ring(pair.a, who);
      await answerCall(pair.a, withRecording);
      await q("INSERT INTO whatsapp_call_recordings(account_id,call_id,recorded_by,status,mime_type) VALUES($1,$2,$3,'ready','audio/webm')",
        [pair.a.accountId, withRecording, pair.a.users.agent.userId]);
      await end(pair.a, withRecording);
      const without = await ring(pair.a, who);
      await answerCall(pair.a, without);
      await end(pair.a, without);
      for (const job of await jobs(pair.a)) await run(pair.a, job);
      expect(hub.calls.map((c) => c.properties.hs_call_body.includes('Recording: play it in the chat in Bodhinox'))).toEqual([true, false]);

      await q('UPDATE crm_connections SET call_recording_links=false WHERE id=$1', [conn]);
      const off = await ring(pair.a, who);
      await answerCall(pair.a, off);
      await q("INSERT INTO whatsapp_call_recordings(account_id,call_id,recorded_by,status,mime_type) VALUES($1,$2,$3,'ready','audio/webm')",
        [pair.a.accountId, off, pair.a.users.agent.userId]);
      await end(pair.a, off);
      await run(pair.a, (await jobs(pair.a)).at(-1)!);
      expect(hub.calls[2].properties.hs_call_body).not.toContain('Recording');

      // A recording still being made counts; a failed one does not.
      await q('UPDATE crm_connections SET call_recording_links=true WHERE id=$1', [conn]);
      for (const status of ['recording', 'failed']) {
        const id = await ring(pair.a, who);
        await answerCall(pair.a, id);
        await q('INSERT INTO whatsapp_call_recordings(account_id,call_id,recorded_by,status,mime_type) VALUES($1,$2,$3,$4,$5)',
          [pair.a.accountId, id, pair.a.users.agent.userId, status, 'audio/webm']);
        await end(pair.a, id);
        await run(pair.a, (await jobs(pair.a)).at(-1)!);
      }
      expect(hub.calls.slice(3).map((c) => c.properties.hs_call_body.includes('Recording: play it'))).toEqual([true, false]);
    });

    it('skips when turned off after queueing, while paused, or no longer linked (Try again works once linked)', async () => {
      const conn = await connection(pair.a);
      const first = await finished(pair.a, conn);
      await q('UPDATE crm_connections SET log_calls=false WHERE id=$1', [conn]);
      await run(pair.a, first.job);
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'skipped', code: 'turned_off' });
      await q('UPDATE crm_connections SET log_calls=true WHERE id=$1', [conn]);

      const second = await finished(pair.a, conn);
      await q('DELETE FROM crm_record_links WHERE contact_id=$1', [second.who.contactId]);
      await run(pair.a, second.job);
      const row = (await logRows(pair.a)).at(-1)!;
      expect(row).toMatchObject({ status: 'skipped', code: 'not_linked' });
      await q("INSERT INTO crm_record_links(account_id,connection_id,contact_id,external_object,external_id,origin) VALUES($1,$2,$3,'contact','9001','found')",
        [pair.a.accountId, conn, second.who.contactId]);
      expect((await retry(pair.a, row.id)).status).toBe(200);
      await run(pair.a, (await jobs(pair.a)).at(-1)!);
      expect(hub.calls).toHaveLength(1);

      const third = await finished(pair.a, conn);
      await q('UPDATE accounts SET is_demo=true WHERE id=$1', [pair.a.accountId]);
      try {
        await run(pair.a, third.job);
      } finally {
        await q('UPDATE accounts SET is_demo=false WHERE id=$1', [pair.a.accountId]);
      }
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'skipped', code: 'workspace_paused' });
      expect(hub.calls).toHaveLength(1);
    });
  });

  describe('outcomes', () => {
    it('an unclear outcome is never re-sent by itself; Send again sends once more, It was sent settles the row', async () => {
      const conn = await connection(pair.a);
      for (const fail of [() => ({ ok: false as const, error: 'timeout' }), () => reply(503, {})]) {
        hub.reset();
        const { id, who, job } = await finished(pair.a, conn);
        hub.onCall = fail;
        await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
        const row = (await logRows(pair.a)).at(-1)!;
        expect(row).toMatchObject({ status: 'unknown', code: 'outcome_unknown' });
        // Needs review names the person and the chat from the call, not from the key's call id.
        const review = await listNeedsReview({ accountId: pair.a.accountId, role: 'owner' }, { kind: 'crm' });
        expect(review.items).toHaveLength(1);
        expect(review.items[0]).toMatchObject({ contact: { id: who.contactId, name: 'Asha Secretname' }, conversation_id: who.conversationId });
        const key = `${pair.a.accountId}:crm:${conn}:${id}:call_log`;
        expect((await q<{ status: string }>('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [key]))[0].status).toBe('unknown');
        hub.onCall = null;
        const calls = h.safeFetch.mock.calls.length;
        await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
        expect(h.safeFetch.mock.calls.length).toBe(calls);
        expect((await retry(pair.a, row.id)).status).toBe(200);
        await run(pair.a, job);
        expect(hub.calls).toHaveLength(1);
        expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'done' });
      }

      const { id, job } = await finished(pair.a, conn);
      hub.onCall = () => reply(500, {});
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      const [intent] = await q<{ id: string }>('SELECT id::text AS id FROM outbound_intents WHERE idempotency_key=$1', [`${pair.a.accountId}:crm:${conn}:${id}:call_log`]);
      await resolveNeedsReview({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }, intent.id, 'was_sent');
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'done', code: 'marked_sent' });
    });

    it('a definite refusal fails with a code and Try again sends once; rate limits are retried while attempts remain', async () => {
      const conn = await connection(pair.a);
      const { job } = await finished(pair.a, conn);
      hub.onCall = () => reply(400, { category: 'VALIDATION_ERROR' });
      await run(pair.a, job);
      const row = (await logRows(pair.a))[0];
      expect(row.status).toBe('failed');
      expect(row.code).toBeTruthy();
      hub.onCall = null;
      expect((await retry(pair.a, row.id)).status).toBe(200);
      const retried = (await jobs(pair.a)).at(-1)!;
      expect(retried.dedupe_key).toMatch(/^crm-retry:/);
      await run(pair.a, retried);
      await run(pair.a, retried);
      expect(hub.calls).toHaveLength(1);

      const busy = await finished(pair.a, conn);
      hub.onCall = () => reply(429, {});
      await expect(run(pair.a, busy.job, 1)).rejects.toMatchObject({ kind: 'rate_limited' });
      await run(pair.a, busy.job, 5);
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'failed', code: 'rate_limited' });
    });
  });

  // ca2-e. The job is written here as src/lib/voice writes it.
  describe('AI phone calls', () => {
    const phoneCall = async (t: TenantFixture, contactId: string | null, over: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = { account_id: t.accountId, channel: 'pstn', direction: 'inbound', status: 'completed', contact_id: contactId,
        livekit_call_id: `SCL_secret_${randomUUID()}`, engine: 'secret_engine', max_call_seconds: 300, started_at: new Date(Date.now() - 180_000),
        answered_at: new Date(Date.now() - 175_000), ended_at: new Date(Date.now() - 50_000), duration_seconds: 125, provider_confirmed_at: new Date(), ...over };
      const names = Object.keys(row);
      return (await q<{ id: string }>(`INSERT INTO voice_calls(${names.join(',')}) VALUES(${names.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id::text AS id`, Object.values(row)))[0].id;
    };
    const queue = async (t: TenantFixture, conn: string, callId: string) => {
      await q(`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,lane_key,run_at,max_attempts) VALUES('crm.sync',$1,$2,$3,$4,now()+interval '2 minutes',5)`,
        [t.accountId, JSON.stringify({ connectionId: conn, kind: 'call_log', subjectId: callId }), `crm:${conn}:call_log:${callId}`, `crm:${conn}`]);
      return (await jobs(t)).find((job) => job.payload.subjectId === callId)!;
    };
    beforeEach(() => vi.stubEnv('VOICE_AGENT_ENABLED', 'true'));
    afterEach(() => q('DELETE FROM voice_calls WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]));

    it('posts one activity with exactly the metadata of the call, never twice, also while WhatsApp calling is off', async () => {
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      const spies = (['warn', 'error', 'log', 'info'] as const).map((name) => vi.spyOn(console, name));
      const conn = await connection(pair.a, { links: true });
      const who = await person(pair.a, conn);
      const id = await phoneCall(pair.a, who.contactId);
      await q("INSERT INTO voice_call_summaries(account_id,call_id,summary,outcome,sentiment) VALUES($1,$2,'summarysecret','interested','neutral')", [pair.a.accountId, id]);
      const job = await queue(pair.a, conn, id);
      await run(pair.a, job);
      await run(pair.a, job);
      expect(hub.calls).toHaveLength(1);
      expect(hub.calls[0].contact).toBe('9001');
      expect(hub.calls[0].properties).toEqual({ hs_timestamp: expect.anything(), hs_call_title: 'Incoming phone call', hs_call_status: 'COMPLETED', hs_call_direction: 'INBOUND',
        hs_call_duration: '125000', hs_call_body: `Outcome: answered<br>Length: 2:05<br>Open the call: https://app.test/inbox/calls/ai/${id}` });
      expect(await logRows(pair.a)).toEqual([expect.objectContaining({ status: 'done', code: null, external_id: '9001', dedupe_key: `call_log:${id}` })]);
      const seen = JSON.stringify([h.safeFetch.mock.calls, spies.flatMap((spy) => spy.mock.calls)]);
      for (const secret of [who.phone, 'Secretname', 'SCL_secret', 'secret_engine', 'summarysecret', 'interested']) expect(seen, secret).not.toContain(secret);
    });

    it('a missed one; the recording line only with the option on and a recording that did not fail', async () => {
      const conn = await connection(pair.a, { links: true });
      const { contactId } = await person(pair.a, conn);
      const none = { answered_at: null, duration_seconds: null };
      await run(pair.a, await queue(pair.a, conn, await phoneCall(pair.a, contactId, { ...none, status: 'missed' })));
      expect(hub.calls[0].properties).toMatchObject({ hs_call_title: 'Missed phone call', hs_call_status: 'NO_ANSWER', hs_call_duration: '0' });
      for (const [status, links] of [['ready', true], ['failed', true], ['ready', false]] as const) {
        await q('UPDATE crm_connections SET call_recording_links=$2 WHERE id=$1', [conn, links]);
        const id = await phoneCall(pair.a, contactId);
        await q("INSERT INTO voice_call_recordings(account_id,call_id,status,mime_type,byte_size,ready_at,upload_expires_at) VALUES($1,$2,$3,'audio/ogg',5,CASE WHEN $3='ready' THEN now() END,now())",
          [pair.a.accountId, id, status]);
        await run(pair.a, await queue(pair.a, conn, id));
      }
      expect(hub.calls.slice(1).map((c) => c.properties.hs_call_body.includes('Recording: play it on the call page in Bodhinox'))).toEqual([true, false, false]);
    });

    it('sends nothing and writes no row for a call that is not confirmed, a browser test, one without a contact, one that is also a WhatsApp call, or while AI calling is off', async () => {
      const conn = await connection(pair.a);
      const who = await person(pair.a, conn);
      const whatsapp = await ring(pair.a, who, 'missed');
      await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='crm.sync'", [pair.a.accountId]);
      const erased = await person(pair.a, conn);
      const ofErased = await phoneCall(pair.a, erased.contactId);
      await q('DELETE FROM contacts WHERE id=$1', [erased.contactId]);
      for (const id of [await phoneCall(pair.a, who.contactId, { provider_confirmed_at: null }), await phoneCall(pair.a, who.contactId, { channel: 'web_test', provider_confirmed_at: null }),
        await phoneCall(pair.a, null), await phoneCall(pair.a, who.contactId, { channel: 'whatsapp', whatsapp_call_id: whatsapp }), ofErased, randomUUID()])
        await run(pair.a, await queue(pair.a, conn, id));
      const job = await queue(pair.a, conn, await phoneCall(pair.a, who.contactId));
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      await run(pair.a, job);
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await logRows(pair.a)).toEqual([]);
      // And a WhatsApp call while only AI calling is on.
      vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      await run(pair.a, await queue(pair.a, conn, whatsapp));
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await logRows(pair.a)).toEqual([]);
    });

    it("skips one that is turned off or not linked, and does nothing under another workspace", async () => {
      const conn = await connection(pair.a);
      const loose = await person(pair.a, conn, false);
      await run(pair.a, await queue(pair.a, conn, await phoneCall(pair.a, loose.contactId)));
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'skipped', code: 'not_linked' });
      const job = await queue(pair.a, conn, await phoneCall(pair.a, (await person(pair.a, conn)).contactId));
      await handleCrmSyncJob(pair.b.accountId, job.payload, { attempts: 1, maxAttempts: 5 });
      const theirs = await queue(pair.a, conn, await phoneCall(pair.b, (await person(pair.b, null)).contactId));
      await run(pair.a, theirs);
      expect(await logRows(pair.a)).toHaveLength(1);
      await q('UPDATE crm_connections SET log_calls=false WHERE id=$1', [conn]);
      await run(pair.a, job);
      expect((await logRows(pair.a)).at(-1)).toMatchObject({ status: 'skipped', code: 'turned_off' });
      expect(h.safeFetch).not.toHaveBeenCalled();
    });

    it('an unclear send names the contact in Needs review, and Try again sends once; refused while that kind of call is off', async () => {
      const conn = await connection(pair.a);
      const who = await person(pair.a, conn);
      const id = await phoneCall(pair.a, who.contactId);
      const job = await queue(pair.a, conn, id);
      hub.onCall = () => ({ ok: false, error: 'timeout' });
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      const review = await listNeedsReview({ accountId: pair.a.accountId, role: 'owner' }, { kind: 'crm' });
      expect(review.items).toEqual([expect.objectContaining({ reason: 'outcome_unknown', contact: { id: who.contactId, name: 'Asha Secretname' }, conversation_id: null })]);
      const [row] = await logRows(pair.a);
      expect(row).toMatchObject({ status: 'unknown', code: 'outcome_unknown' });
      hub.onCall = null;
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      expect((await retry(pair.a, row.id)).status).toBe(503);
      vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      expect((await retry(pair.a, row.id)).status).toBe(200);
      await run(pair.a, job);
      expect(hub.calls).toHaveLength(1);
      expect(await logRows(pair.a)).toEqual([expect.objectContaining({ status: 'done' })]);

      // A WhatsApp call's row while only AI calling is on: the job would do nothing, so it is refused.
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
      const old = await finished(pair.a, conn);
      hub.onCall = () => reply(400, {});
      await run(pair.a, old.job);
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      expect((await retry(pair.a, (await logRows(pair.a)).at(-1)!.id)).status).toBe(503);
    });

    it('offers the two switches to a workspace with AI calls only, and says so', async () => {
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      const settings = async (t: TenantFixture) => (await (await LIST(await request(t, 'admin', 'GET', ''))).json())
        .providers.find((p: { provider: string }) => p.provider === 'hubspot').connection.settings;
      const patch = async (t: TenantFixture) => PATCH(await request(t, 'admin', 'PATCH', '/hubspot', { log_calls: true }), ctx(P));
      for (const t of [pair.a, pair.b]) await connection(t, { logCalls: false });
      await phoneCall(pair.a, null);
      expect((await settings(pair.a)).call_log).toEqual({ log_calls: false, call_recording_links: false, voice: true });
      expect(await settings(pair.b)).not.toHaveProperty('call_log');
      const saved = await patch(pair.a);
      expect([saved.status, (await saved.json()).settings.call_log]).toEqual([200, { log_calls: true, call_recording_links: false, voice: true }]);
      expect((await patch(pair.b)).status).toBe(503);
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      expect(await settings(pair.a)).not.toHaveProperty('call_log');
      expect((await patch(pair.a)).status).toBe(503);
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
      expect((await settings(pair.a)).call_log).toEqual({ log_calls: true, call_recording_links: false });
    });
  });

  describe('privacy and tenancy', () => {
    it('keeps the phone, the Meta call id, the SDP and tokens out of payloads, the log and console output', async () => {
      const spies = (['warn', 'error', 'log', 'info'] as const).map((name) => vi.spyOn(console, name));
      const conn = await connection(pair.a);
      const one = await finished(pair.a, conn);
      const two = await finished(pair.a, conn);
      for (const job of await jobs(pair.a)) expect(Object.keys(job.payload).sort()).toEqual(['connectionId', 'kind', 'subjectId']);
      hub.onCall = () => reply(503, {});
      await expect(run(pair.a, one.job)).rejects.toBeInstanceOf(UncertainDispatchError);
      hub.onCall = () => reply(400, {});
      await run(pair.a, two.job);
      const stored = JSON.stringify(await q("SELECT row_to_json(g) AS r FROM crm_sync_log g WHERE account_id=$1 AND kind='call_log'", [pair.a.accountId]))
        + JSON.stringify(await q("SELECT payload, last_error FROM jobs WHERE tenant_id=$1 AND type='crm.sync'", [pair.a.accountId]))
        + JSON.stringify(await q("SELECT last_error FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%:call_log'", [pair.a.accountId]));
      const printed = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      for (const secret of [one.who.phone, two.who.phone, 'wacid.secret', 'sdpsecret', ACCESS, REFRESH, 'Secretname']) {
        expect(stored, secret).not.toContain(secret);
        expect(printed, secret).not.toContain(secret);
      }
      const sent = JSON.stringify(h.safeFetch.mock.calls);
      for (const secret of [one.who.phone, 'wacid.secret', 'sdpsecret', 'Secretname']) expect(sent, secret).not.toContain(secret);
    });

    it("keeps each workspace to its own connection, calls and log", async () => {
      const conn = await connection(pair.a);
      // B's call never queues for A's connection, even for a contact id A has linked.
      const theirs = await person(pair.b, null);
      await end(pair.b, await ring(pair.b, theirs), 'missed', null);
      expect(await jobs(pair.a)).toEqual([]);
      expect(await jobs(pair.b)).toEqual([]);
      const { job } = await finished(pair.a, conn);
      // A's job run under B's workspace does nothing.
      await handleCrmSyncJob(pair.b.accountId, job.payload, { attempts: 1, maxAttempts: 5 });
      expect(h.safeFetch).not.toHaveBeenCalled();
      await run(pair.a, job);
      expect(hub.calls).toHaveLength(1);
      expect(await withTenant(pair.b.users.owner.context, (tx) => tx.$queryRaw`SELECT id FROM crm_sync_log`)).toEqual([]);
      const bConn = await connection(pair.b, { logCalls: false });
      expect((await PATCH(await request(pair.b, 'owner', 'PATCH', '/hubspot', { log_calls: true }), ctx(P))).status).toBe(200);
      expect(await q('SELECT id::text AS id, log_calls FROM crm_connections WHERE id=ANY($1::uuid[])', [[conn, bConn]]))
        .toEqual(expect.arrayContaining([{ id: conn, log_calls: true }, { id: bConn, log_calls: true }]));
      await q('UPDATE crm_connections SET log_calls=false WHERE id=$1', [conn]);
      expect((await PATCH(await request(pair.b, 'owner', 'PATCH', '/hubspot', { log_calls: true }), ctx(P))).status).toBe(200);
      expect((await q<{ log_calls: boolean }>('SELECT log_calls FROM crm_connections WHERE id=$1', [conn]))[0].log_calls).toBe(false);
    });

    it('only an admin with origin and CSRF proof changes the switches; audited; the app role cannot touch other columns', async () => {
      const conn = await connection(pair.a, { logCalls: false });
      const patch = async (role: FixtureRole, options = {}) => PATCH(await request(pair.a, role, 'PATCH', '/hubspot', { log_calls: true, call_recording_links: true }, options), ctx(P));
      expect((await patch('agent')).status).toBe(403);
      expect((await patch('admin', { omitCsrf: true })).status).toBe(403);
      expect((await patch('admin', { origin: 'https://evil.example' })).status).toBe(403);
      expect((await q('SELECT log_calls, call_recording_links FROM crm_connections WHERE id=$1', [conn]))[0]).toEqual({ log_calls: false, call_recording_links: false });
      for (const bad of [{ log_calls: 'yes' }, { call_recording_links: 1 }])
        expect((await PATCH(await request(pair.a, 'admin', 'PATCH', '/hubspot', bad), ctx(P))).status).toBe(400);
      const ok = await patch('admin');
      expect(ok.status).toBe(200);
      expect((await ok.json()).settings.call_log).toEqual({ log_calls: true, call_recording_links: true });
      expect((await q('SELECT metadata FROM audit_logs WHERE account_id=$1 AND action=$2 ORDER BY created_at DESC LIMIT 1',
        [pair.a.accountId, 'integrations.crm_settings']))[0]).toMatchObject({ metadata: expect.objectContaining({ log_calls: true, call_recording_links: true }) });
      const member = await (await LIST(await request(pair.a, 'agent', 'GET', ''))).json();
      expect(member.providers.find((p: { provider: string }) => p.provider === 'hubspot').connection.settings).toBeNull();
      for (const column of ['status', 'credentials_enc'] as const)
        await expect(withTenant(pair.a.users.admin.context, (tx) => tx.$executeRawUnsafe(`UPDATE crm_connections SET ${column}=${column} WHERE account_id=$1::uuid`,
          pair.a.accountId)), column).rejects.toThrow(/permission denied/);
    });
  });

  describe('with WHATSAPP_CALLING_ENABLED unset', () => {
    it('hides the switches, refuses changes and drops queued jobs without a call or a row', async () => {
      const conn = await connection(pair.a);
      const { job } = await finished(pair.a, conn);
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      const admin = await (await LIST(await request(pair.a, 'admin', 'GET', ''))).json();
      expect(admin.providers.find((p: { provider: string }) => p.provider === 'hubspot').connection.settings).not.toHaveProperty('call_log');
      const refused = await PATCH(await request(pair.a, 'admin', 'PATCH', '/hubspot', { log_calls: false }), ctx(P));
      expect(refused.status).toBe(503);
      expect((await refused.json()).code).toBe('not_enabled');
      await run(pair.a, job);
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await logRows(pair.a)).toEqual([]);
    });

    it('refuses Try again on a call row without changing it or queuing a job', async () => {
      const conn = await connection(pair.a);
      const { job } = await finished(pair.a, conn);
      hub.onCall = () => reply(400, { category: 'VALIDATION_ERROR' });
      await run(pair.a, job);
      const [row] = await logRows(pair.a);
      expect(row.status).toBe('failed');
      const before = (await jobs(pair.a)).length;
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      const refused = await retry(pair.a, row.id);
      expect(refused.status).toBe(503);
      expect((await refused.json()).code).toBe('not_enabled');
      expect((await logRows(pair.a))[0]).toMatchObject({ status: 'failed', code: row.code });
      expect(await jobs(pair.a)).toHaveLength(before);
    });
  });
});
