// ca1-b: no token reaches another workspace, or another call of its own, on any route; the platform's live-call limit
// holds across workspaces; the app role gets nothing. Real handlers and roles; no storage call is allowed to leave.
import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import {
  answered, claimedCall, finish, grantCall, inboundBody, metrics, outboundCall, postVoice, q, ready, recording, resetVoice, setUpVoice, TOKEN_ROUTE_BODIES, TOKEN_ROUTES, turn,
  VOICE_TEST_SECRET, type GrantedCall, type VoiceTenant,
} from '@/test/tenancy/voice';

const CALL_TABLES = ['voice_call_tokens', 'voice_call_turns', 'voice_call_events', 'voice_call_metrics', 'voice_call_recordings'];

/** Every row of one call, as text. */
async function snapshot(callId: string): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  for (const table of ['voice_calls', ...CALL_TABLES]) {
    const rows = await q<{ row: string }>(`SELECT t::text AS row FROM ${table} t WHERE ${table === 'voice_calls' ? 'id' : 'call_id'} = $1 ORDER BY 1`, [callId]);
    found[table] = rows.map((r) => r.row);
  }
  return found;
}

/** An answered call with a row in every table, and words that no other call has. */
async function fullCall(t: VoiceTenant, words: string): Promise<GrantedCall> {
  const call = await grantCall(t);
  expect((await postVoice('turns', { turns: [turn(0, words)], events: [answered()] }, call.token)).status).toBe(200);
  expect((await postVoice('metrics', metrics(1, 0), call.token)).status).toBe(200);
  expect((await postVoice('recording-url', recording(), call.token)).status).toBe(200);
  for (const rows of Object.values(await snapshot(call.callId))) expect(rows.length).toBeGreaterThan(0);
  return call;
}

describe.skipIf(!fixtureDatabaseUrls())('internal voice API keeps workspaces and calls apart (ca1-b)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voicetenancy' });
    a = await setUpVoice(pair.a);
    b = await setUpVoice(pair.b);
  }, 120_000);
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true',
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
      S3_BUCKET: 'b', S3_ENDPOINT: 'http://127.0.0.1:1', S3_REGION: 'auto', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test',
    })) vi.stubEnv(name, value);
    vi.stubGlobal('fetch', async () => { throw new Error('network disabled in this test'); });
    vi.spyOn(S3Client.prototype, 'send').mockImplementation((async () => ({ ContentLength: 500 })) as never);
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    await resetVoice([a, b]);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it.each([['another workspace', () => b], ['the same workspace', () => a]])('a token never reads or changes a call of %s, on any route', async (_name, other) => {
    const words = 'words of the first call';
    const target = await fullCall(a, words);
    const before = await snapshot(target.callId);
    const intruder = await grantCall(other());
    const bodies: Record<string, object> = {
      ...Object.fromEntries(TOKEN_ROUTES.map((route) => [route, TOKEN_ROUTE_BODIES[route]()])),
      turns: { turns: [turn(0, 'words of the second call'), turn(1)], events: [answered()] }, metrics: metrics(9, 9),
      finish: finish({ recording: 'uploaded', duration_seconds: 5 }),
    };
    expect(TOKEN_ROUTES.at(-1)).toBe('finish'); // session and knowledge are refused after it.
    for (const route of TOKEN_ROUTES) {
      const reply = await postVoice(route, bodies[route], intruder.token);
      expect([route, reply.status]).toEqual([route, 200]);
      const text = JSON.stringify(reply.body);
      expect(text).not.toContain(words);
      expect(text).not.toContain(target.callId);
      if (other() !== a) expect(text).not.toContain(a.accountId);
    }
    expect(await snapshot(target.callId)).toEqual(before);
    // The writes did happen, on the intruder's own call.
    const own = await snapshot(intruder.callId);
    expect(own.voice_call_turns).toHaveLength(2);
    expect(own.voice_call_recordings).toHaveLength(1);
    for (const table of CALL_TABLES)
      expect(await q(`SELECT DISTINCT account_id::text AS id FROM ${table} WHERE call_id = $1`, [intruder.callId])).toEqual([{ id: other().accountId }]);
  });

  it.each([['another workspace', () => b], ['the same workspace', () => a]])('a call we make is not dialled, ended or read through a call of %s (ca3-c)', async (_name, other) => {
    const target = await outboundCall(a), before = await snapshot(target.callId);
    const intruder = await claimedCall(other(), 'pstn', true);
    const granted = await postVoice('claim', { claim: intruder.claim, service_version: '1' });
    expect(granted).toMatchObject({ status: 200, body: { call_id: intruder.callId } });
    const post = (route: 'turns' | 'finish', body: object) => postVoice(route, body, granted.body.token);
    const over = finish({ outcome: 'not_answered', reason: 'busy' });
    // No request can name the other call, although the reply to "claim" now has such an id.
    expect((await post('turns', { turns: [], events: [ready()], call_id: target.callId })).status).toBe(422);
    expect((await post('turns', { turns: [], events: [{ ...ready(), call_id: target.callId }] })).status).toBe(422);
    expect((await post('finish', { ...over, call_id: target.callId })).status).toBe(422);
    expect((await postVoice('claim', { claim: target.claim, service_version: '1' })).body).toEqual({ error: 'claim_used' });
    for (const reply of [granted, await post('turns', { turns: [], events: [ready()] }), await post('finish', over)]) {
      expect(reply.status).toBe(200);
      expect(JSON.stringify(reply.body)).not.toContain(target.callId);
    }
    expect(await snapshot(target.callId)).toEqual(before);
    expect(await q("SELECT tenant_id::text AS tenant, payload FROM jobs WHERE dedupe_key = ANY($1::text[])", [[target.callId, intruder.callId].map((id) => `voice-dial-place:${id}`)]))
      .toEqual([{ tenant: other().accountId, payload: { callId: intruder.callId } }]);
  });

  it('gives the last slot of the platform to one of two workspaces', async () => {
    for (let round = 0; round < 5; round++) {
      await q('DELETE FROM voice_calls WHERE account_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      vi.stubEnv('VOICE_MAX_LIVE_CALLS', '1');
      const replies = await Promise.all([postVoice('inbound', inboundBody(a)), postVoice('inbound', inboundBody(b))]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(replies.find((r) => r.status === 409)!.body).toEqual({ error: 'platform_busy' });
    }
  });
  it('gives the last slot of the workspace to one of a claim and a phone call', async () => {
    const { claim } = await claimedCall(a);
    vi.stubEnv('VOICE_MAX_LIVE_CALLS_PER_WORKSPACE', '1');
    const replies = await Promise.all([postVoice('inbound', inboundBody(a)), postVoice('claim', { claim, service_version: '1' })]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(replies.find((r) => r.status === 409)!.body).toEqual({ error: 'workspace_busy' });
  });

  it('a locked contact of one workspace holds up no call of another', async () => {
    const [{ phone }] = await q<{ phone: string }>('SELECT phone FROM contacts WHERE id = $1', [a.contactId]);
    const holder = await fixtureOwnerPool().connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM contacts WHERE id = $1 FOR UPDATE', [a.contactId]);
      const started = Date.now(), blocked = postVoice('inbound', inboundBody(a, { caller_number: `+${phone}` }));
      await new Promise((resolve) => setTimeout(resolve, 500)); // The insert of A's call now waits for the contact.
      expect((await postVoice('inbound', inboundBody(b))).status).toBe(200);
      expect(Date.now() - started).toBeLessThan(3_000);
      // A's own request ends by itself within its 5 s, and leaves nothing behind.
      expect(await blocked).toMatchObject({ status: 503, body: { error: 'unavailable' } });
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(await q('SELECT 1 FROM voice_calls WHERE account_id = $1', [a.accountId])).toEqual([]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('counts the live calls of every workspace, while the rows stay hidden', async () => {
    const counts = (t: VoiceTenant) => withTenant({ accountId: t.accountId, role: 'owner' }, async (tx) => (await tx.$queryRaw<{ live: number; visible: number }[]>`
      SELECT voice_live_calls() AS live, (SELECT count(*)::int FROM voice_call_tokens) AS visible`)[0], getWorkerPrisma());
    expect(await counts(a)).toEqual({ live: 0, visible: 0 });
    await grantCall(b);
    // 0 here means that the owner policy of the lookup functions is missing, and with it the limit.
    expect(await counts(a)).toEqual({ live: 1, visible: 0 });
    expect(await counts(b)).toEqual({ live: 1, visible: 1 });
  });

  it('the app role reads neither table and runs none of the functions, even as an owner', async () => {
    const hash = '0'.repeat(64);
    const attempts: Record<string, (tx: TenantTransaction) => Promise<unknown>> = {
      receipts: (tx) => tx.$queryRaw`SELECT count(*)::int AS n FROM voice_internal_receipts`,
      tokens: (tx) => tx.$queryRaw`SELECT count(*)::int AS n FROM voice_call_tokens`,
      claim: (tx) => tx.$queryRaw`SELECT token_id::text FROM resolve_voice_call_claim(${hash})`,
      token: (tx) => tx.$queryRaw`SELECT token_id::text FROM resolve_voice_call_token(${hash})`,
      live: (tx) => tx.$queryRaw`SELECT voice_live_calls() AS n`,
      pack: (tx) => tx.$queryRaw`SELECT content FROM voice_knowledge_pack(${a.accountId}::uuid, 10)`,
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      await expect(withTenant(a.users.owner.context, attempt), name).rejects.toThrow(/permission denied/);
      // The same statement is good for the worker, so the refusal above is about the role.
      await expect(withTenant({ accountId: a.accountId, role: 'owner' }, attempt, getWorkerPrisma()), name).resolves.toBeDefined();
    }
  });
});
