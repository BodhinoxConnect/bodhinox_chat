// ca1-b, the start of a call on PostgreSQL through the real routes and the worker role: what internal-api.integration does
// not cover. Number forms, a removed line, a deleted agent, a large knowledge base, and requests that wait for a lock.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { claimedCall, grantCall, inboundBody, postVoice, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { claimCall, grantInbound } from './inbound';

const calls = (t: VoiceTenant) => q('SELECT 1 FROM voice_calls WHERE account_id = $1', [t.accountId]);
/** Ends once a request waits for a row that somebody else is changing. */
const waitsForRow = () => vi.waitFor(async () => {
  expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).not.toEqual([]);
}, { timeout: 4_000, interval: 20 });
const refusal = (work: Promise<unknown>) => work.then(() => 'granted', (error: { code?: string }) => error.code);

describe.skipIf(!fixtureDatabaseUrls())('voice call start on PostgreSQL (ca1-b)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voiceinbound' });
    a = await setUpVoice(pair.a);
    b = await setUpVoice(pair.b);
  }, 120_000);
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true',
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    await resetVoice([a, b]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it.each([['+', (n: string) => `+${n}`], ['bare', (n: string) => n], ['trunk zero', (n: string) => `0${n.slice(2)}`]])('finds the line with the dialled number in %s form', async (_form, write) => {
    expect((await postVoice('inbound', inboundBody(a, { dialled_number: write(a.number) }))).status).toBe(200);
  });

  it('a removed line is line_unknown and stores nothing', async () => {
    await q('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [a.lineId]);
    try {
      expect((await postVoice('inbound', inboundBody(a))).body).toEqual({ error: 'line_unknown' });
    } finally {
      await q('UPDATE voice_lines SET deleted_at = NULL WHERE id = $1', [a.lineId]);
    }
    expect(await calls(a)).toEqual([]);
  });

  it('no settings row means voice is off', async () => {
    await q('DELETE FROM voice_settings WHERE account_id = $1', [a.accountId]);
    try {
      expect((await postVoice('inbound', inboundBody(a))).body).toEqual({ error: 'line_off' });
    } finally {
      await q('INSERT INTO voice_settings(account_id, enabled, consent_confirmed_at) VALUES($1, true, now())', [a.accountId]);
    }
  });

  it('a caller whose contact is merged away while the call is stored is served, and linked to the contact that was kept', async () => {
    const body = inboundBody(a);
    const contact = async (phone: string, email: string | null) => (await q<{ id: string }>(
      "INSERT INTO contacts(account_id, user_id, phone, email, name) VALUES($1, $2, $3, $4, 'Caller') RETURNING id::text", [a.accountId, a.users.owner.userId, phone, email]))[0].id;
    const gone = await contact(body.caller_number.slice(1), null), kept = await contact('', 'twin@example.invalid');
    let reply!: ReturnType<typeof postVoice>;
    await withTenant({ ...a.users.owner.context, userId: a.users.owner.userId }, async (tx) => {
      await tx.$queryRaw`SELECT crm_merge_contacts(${kept}::uuid, ${gone}::uuid, true)`;
      // Still sees the old contact, and must wait for it.
      reply = postVoice('inbound', body);
      await waitsForRow();
    }, getPrisma());
    expect((await reply).status).toBe(200);
    expect(await q('SELECT status, contact_id::text, remote_phone FROM voice_calls WHERE account_id = $1', [a.accountId]))
      .toEqual([{ status: 'ringing', contact_id: kept, remote_phone: null }]);
  });

  it.each([['+393461234567', '+3903461234567'], ['+49301234567', '+4931234567']])('a caller %s is not linked to %s, another person, and erasing the caller finds the call', async (caller, other) => {
    const contact = async (phone: string) => (await q<{ id: string }>(
      "INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Caller') RETURNING id::text", [a.accountId, a.users.owner.userId, phone]))[0].id;
    const ids = [await contact(other)];
    try {
      const { callId } = await grantCall(a, { caller_number: caller });
      expect(await q('SELECT contact_id, remote_phone FROM voice_calls WHERE id = $1', [callId])).toEqual([{ contact_id: null, remote_phone: caller.slice(1) }]);
      ids.push(await contact(caller));
      expect(await runContactErasure(a.accountId, { contactId: ids[1] }, randomUUID())).toMatchObject({ voiceCalls: 1 });
      expect(await calls(a)).toEqual([]);
    } finally {
      await q('DELETE FROM contacts WHERE id = ANY($1::uuid[])', [ids]);
    }
  });

  it('an agent deletes the contact of a running call: the service is not cut off, and the call keeps the number', async () => {
    const body = inboundBody(a);
    const [{ id }] = await q<{ id: string }>("INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Caller') RETURNING id::text", [a.accountId, a.users.owner.userId, body.caller_number]);
    const { callId, token } = await grantCall(a, body);
    expect(await q('SELECT contact_id::text FROM voice_calls WHERE id = $1', [callId])).toEqual([{ contact_id: id }]);
    expect(await withTenant({ ...a.users.agent.context, userId: a.users.agent.userId }, (tx) => tx.$executeRaw`DELETE FROM contacts WHERE id = ${id}::uuid`, getPrisma())).toBe(1);
    expect((await postVoice('session', {}, token)).status).toBe(200);
    expect(await q('SELECT contact_id, remote_phone FROM voice_calls WHERE id = $1', [callId])).toEqual([{ contact_id: null, remote_phone: body.caller_number.slice(1) }]);
  });

  it('a caller on the do-not-call list who calls in is answered as always (ca3-d1)', async () => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    const body = inboundBody(a), again = { ...inboundBody(a), caller_number: body.caller_number };
    const before = await postVoice('inbound', body);
    await q("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'voice')", [a.accountId, body.caller_number.slice(1)]);
    try {
      const after = await postVoice('inbound', again);
      expect([before.status, after.status]).toEqual([200, 200]);
      const same = ({ max_call_seconds, channel, direction, purpose, reissued, answered_at_ms, next_seq, ...own }: Record<string, unknown>) =>
        ({ max_call_seconds, channel, direction, purpose, reissued, answered_at_ms, next_seq, fields: Object.keys(own).sort() });
      expect(same(after.body)).toEqual(same(before.body));
      const setup = async (token: string) => (await postVoice('session', {}, token)).body;
      expect(await setup(after.body.token)).toEqual(await setup(before.body.token));
    } finally {
      await q('DELETE FROM voice_dnc_entries WHERE account_id = $1', [a.accountId]);
    }
  });

  it('an agent deleted while the call is stored is no_agent, and the missed call is there', async () => {
    const [{ id }] = await q<{ id: string }>("INSERT INTO ai_agents(account_id, name, enabled) VALUES($1, 'Short-lived', true) RETURNING id::text", [a.accountId]);
    await q('INSERT INTO voice_agent_profiles(account_id, agent_id, enabled) VALUES($1, $2, true)', [a.accountId, id]);
    await q('UPDATE voice_lines SET agent_id = $2 WHERE id = $1', [a.lineId, id]);
    const admin = await fixtureOwnerPool().connect();
    let reply: ReturnType<typeof postVoice>;
    try {
      await admin.query('BEGIN');
      await admin.query('DELETE FROM ai_agents WHERE id = $1', [id]);
      reply = postVoice('inbound', inboundBody(a));
      await waitsForRow();
      await admin.query('COMMIT');
    } finally {
      await admin.query('ROLLBACK');
      admin.release();
    }
    expect((await reply).body).toEqual({ error: 'no_agent' });
    expect(await q('SELECT status, end_reason, agent_id FROM voice_calls WHERE account_id = $1', [a.accountId])).toEqual([{ status: 'missed', end_reason: 'no_agent', agent_id: null }]);
  });

  it('a line removed while the call is stored is line_unknown and stores nothing', async () => {
    const admin = await fixtureOwnerPool().connect();
    let reply: ReturnType<typeof postVoice>;
    try {
      await admin.query('BEGIN');
      // As removeVoiceLine: the lock, then the removal.
      await admin.query('SELECT 1 FROM voice_lines WHERE id = $1 FOR UPDATE', [a.lineId]);
      await admin.query('UPDATE voice_lines SET deleted_at = now() WHERE id = $1', [a.lineId]);
      reply = postVoice('inbound', inboundBody(a));
      await waitsForRow();
      await admin.query('COMMIT');
      expect((await reply).body).toEqual({ error: 'line_unknown' });
    } finally {
      await admin.query('ROLLBACK');
      admin.release();
      await q('UPDATE voice_lines SET deleted_at = NULL WHERE id = $1', [a.lineId]);
    }
    expect(await calls(a)).toEqual([]);
  });

  it('session: an agent that was deleted since the grant is no_agent', async () => {
    const [{ id }] = await q<{ id: string }>("INSERT INTO ai_agents(account_id, name, enabled) VALUES($1, 'Short-lived', true) RETURNING id::text", [a.accountId]);
    await q('INSERT INTO voice_agent_profiles(account_id, agent_id, enabled) VALUES($1, $2, true)', [a.accountId, id]);
    await q('UPDATE voice_lines SET agent_id = $2 WHERE id = $1', [a.lineId, id]);
    const { token } = await grantCall(a);
    expect((await postVoice('session', {}, token)).status).toBe(200);
    await q('DELETE FROM ai_agents WHERE id = $1', [id]);
    expect((await postVoice('session', {}, token)).body).toEqual({ error: 'no_agent' });
  });

  it('session: says that something was left out when there is more than the 200 chunks the function returns', async () => {
    const [{ id }] = await q<{ id: string }>("INSERT INTO ai_knowledge_documents(account_id, title, content) VALUES($1, 'D', 'x') RETURNING id::text", [a.accountId]);
    await q("INSERT INTO ai_knowledge_chunks(document_id, account_id, content, chunk_index) SELECT $1, $2, 'fact ' || i, i FROM generate_series(0, 209) i", [id, a.accountId]);
    const { body } = await postVoice('session', {}, (await grantCall(a)).token);
    expect([body.knowledge_pack.length, body.knowledge_cut]).toEqual([40, true]);
  });

  it('inbound and claim end by themselves when their time is up, while the live-call lock is still held, and store nothing', async () => {
    const { claim } = await claimedCall(b);
    const blocker = await fixtureOwnerPool().connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext('voice_live_calls'))");
      const started = Date.now();
      // One second of the five is left.
      const results = await Promise.all([
        refusal(grantInbound(inboundBody(a) as Parameters<typeof grantInbound>[0], started - 4_000)),
        refusal(claimCall({ claim, service_version: 'test-1' }, started - 4_000)),
      ]);
      expect(results).toEqual(['unavailable', 'unavailable']);
      expect(Date.now() - started).toBeLessThan(2_500);
      // Their connections are free too: nothing still waits in the database.
      expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).toEqual([]);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    expect(await calls(a)).toEqual([]);
    // The claim was not used up.
    expect((await postVoice('claim', { claim, service_version: 'test-1' })).status).toBe(200);
  });
});
