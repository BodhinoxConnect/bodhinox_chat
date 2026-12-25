// v2.0-g call events on PostgreSQL: which change of a call, permission or recording records which event and once, what
// the rows hold, tenancy, and that a dispatched call event reaches the workspace's own endpoints and no rule or flow.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { EVENT_TRIGGER_TYPES } from '@/lib/events/types';
import { withJobScope } from '@/lib/jobs/scope';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';

const all = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
let pair: TenantPair, a: TenantFixture, b: TenantFixture;
let seq = 0;

/** As every writer does: the worker role, inside the workspace's tenant. */
const write = (t: TenantFixture, sql: string, ...params: unknown[]) =>
  withTenant({ accountId: t.accountId, role: 'owner' }, (tx) => tx.$executeRawUnsafe(sql, ...params), getWorkerPrisma());

async function call(status: string, t = a, direction = 'inbound'): Promise<string> {
  const id = randomUUID();
  await write(t, `INSERT INTO whatsapp_calls(id,account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,started_at,last_event_at)
    VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7::uuid,$8::uuid,now(),now())`,
  id, t.accountId, t.whatsappConfigId, `wacid.secret.${++seq}.${id}`, direction, status, t.contactId, t.conversationId);
  return id;
}
const move = (id: string, set: string, t = a) => write(t, `UPDATE whatsapp_calls SET ${set}, updated_at=now() WHERE account_id=$1::uuid AND id=$2::uuid`, t.accountId, id);
const events = (subject: string) => all('SELECT id::text AS id, account_id::text AS account_id, type, contact_id::text AS contact_id, data FROM domain_events WHERE subject_id=$1 ORDER BY occurred_at, type', [subject]);
const types = async (subject: string) => (await events(subject)).map((e) => e.type);
const run = (accountId: string, eventId: string) => withJobScope({ accountId, role: 'owner' }, () => handleEventDispatchJob(accountId, { eventId }));

describe.skipIf(!fixtureDatabaseUrls())('call events on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    pair = await createTenantPair({ label: 'call-events' });
    ({ a, b } = pair);
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);
  beforeEach(() => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALL_RECORDING_ENABLED', 'true');
  });

  it('records ringing, answered and ended once each, with one dispatch job per event', async () => {
    const id = await call('ringing');
    expect(await types(id)).toEqual(['call.ringing']);
    // Nothing but a change of status is an event.
    await move(id, `answered_by='${a.users.owner.userId}', sdp_offer='v=0 secret'`);
    expect(await types(id)).toEqual(['call.ringing']);
    for (let i = 0; i < 2; i++) await move(id, "status='accepted', accepted_at=now()");
    for (let i = 0; i < 2; i++) await move(id, "status='completed', ended_at=now(), duration_seconds=7, sdp_offer=NULL");
    const rows = await events(id);
    expect(rows.map((e) => e.type)).toEqual(['call.ringing', 'call.answered', 'call.ended']);
    expect(rows[2]).toMatchObject({ account_id: a.accountId, contact_id: a.contactId, data: {
      call_id: id, direction: 'inbound', status: 'completed', number_id: a.whatsappConfigId, conversation_id: a.conversationId,
      answered_by_user_id: a.users.owner.userId, duration_seconds: 7 } });
    const jobs = await all("SELECT dedupe_key, tenant_id::text AS tenant_id FROM jobs WHERE type='events.dispatch' AND dedupe_key = ANY($1)", [rows.map((e) => `domain-event:${e.id}`)]);
    expect(jobs).toHaveLength(3);
    expect(jobs.every((job) => job.tenant_id === a.accountId)).toBe(true);
    const [contact] = await all('SELECT phone, name FROM contacts WHERE id=$1', [a.contactId]);
    const text = JSON.stringify(rows);
    for (const secret of ['wacid.', 'v=0', 'sdp', 'phone', contact.phone, contact.name].filter(Boolean)) expect(text).not.toContain(secret);
  });

  it('maps missed, unknown and dialing', async () => {
    const missed = await call('ringing');
    await move(missed, "status='missed', ended_at=now()");
    expect(await types(missed)).toEqual(['call.ringing', 'call.missed']);
    expect(await types(await call('missed'))).toEqual(['call.missed']);

    const unsure = await call('accepted');
    await move(unsure, "status='unknown', ended_at=now()");
    await move(unsure, "status='completed', duration_seconds=3");
    expect(await types(unsure)).toEqual(['call.answered', 'call.ended']);
    expect((await events(unsure))[1].data.status).toBe('unknown');

    const out = await call('dialing', a, 'outbound');
    expect(await events(out)).toMatchObject([{ type: 'call.ringing', data: { direction: 'outbound', status: 'dialing' } }]);
    await move(out, "status='rejected', ended_at=now()");
    expect(await types(out)).toEqual(['call.ringing', 'call.ended']);
  });

  it('records a permission when it changes, not when it is written again', async () => {
    const id = randomUUID();
    await write(a, 'INSERT INTO whatsapp_call_permissions(id,account_id,whatsapp_config_id,contact_id) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid)',
      id, a.accountId, a.whatsappConfigId, a.contactId);
    expect(await types(id)).toEqual([]);
    const set = (values: string) => write(a, `UPDATE whatsapp_call_permissions SET ${values}, updated_at=now() WHERE account_id=$1::uuid AND id=$2::uuid`, a.accountId, id);
    await set("status='pending'");
    for (let i = 0; i < 2; i++) await set("status='granted', is_permanent=false, expires_at='2027-03-01T00:00:00Z', response_source='user_action'");
    const rows = await events(id);
    expect(rows).toMatchObject([
      { type: 'call.permission_updated', data: { status: 'pending' } },
      { type: 'call.permission_updated', contact_id: a.contactId, data: { permission_id: id, number_id: a.whatsappConfigId, status: 'granted', is_permanent: false, source: 'user_action' } },
    ]);
    expect(rows).toHaveLength(2);
    expect(Date.parse(rows[1].data.expires_at)).toBe(Date.parse('2027-03-01T00:00:00Z'));
  });

  it('records a recording once, when it is ready and still has its call', async () => {
    const recording = async (callId: string | null) => {
      const id = randomUUID();
      await write(a, "INSERT INTO whatsapp_call_recordings(id,account_id,call_id,recorded_by,status,mime_type) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,'processing','audio/webm')",
        id, a.accountId, callId, a.users.owner.userId);
      for (const status of ['ready', 'ready', 'processing', 'ready'])
        await write(a, 'UPDATE whatsapp_call_recordings SET status=$3, duration_seconds=5 WHERE account_id=$1::uuid AND id=$2::uuid', a.accountId, id, status);
      return id;
    };
    const id = await call('completed');
    const recordingId = await recording(id);
    expect((await events(id)).filter((e) => e.type === 'call.recording_ready')).toMatchObject([
      { contact_id: a.contactId, data: { call_id: id, recording_id: recordingId, duration_seconds: 5, partial: false } },
    ]);
    const before = (await all("SELECT count(*)::int AS n FROM domain_events WHERE type='call.recording_ready' AND account_id=$1", [a.accountId]))[0].n;
    await recording(null);
    expect((await all("SELECT count(*)::int AS n FROM domain_events WHERE type='call.recording_ready' AND account_id=$1", [a.accountId]))[0].n).toBe(before);
  });

  it('records a transcript once, when it is ready, with ids only (v2.0-e2)', async () => {
    const add = async () => {
      const callId = await call('completed'), id = randomUUID();
      await write(a, "INSERT INTO whatsapp_call_recordings(id,account_id,call_id,recorded_by,status,mime_type) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,'ready','audio/webm')",
        id, a.accountId, callId, a.users.owner.userId);
      await write(a, 'INSERT INTO whatsapp_call_transcripts(account_id,recording_id,call_id) VALUES($1::uuid,$2::uuid,$3::uuid)', a.accountId, id, callId);
      return { callId, id };
    };
    const set = (id: string, status: string) => write(a, `UPDATE whatsapp_call_transcripts SET status=$3, text=CASE WHEN $3='ready' THEN 'spoken secret' END, duration_seconds=5, language='en'
      WHERE account_id=$1::uuid AND recording_id=$2::uuid`, a.accountId, id, status);
    const done = await add(), silent = await add();
    for (const status of ['ready', 'ready', 'pending', 'ready']) await set(done.id, status);
    for (const status of ['empty', 'failed']) await set(silent.id, status);
    const rows = (await events(done.callId)).filter((e) => e.type === 'call.transcript_ready');
    expect(rows.map((e) => [e.contact_id, e.data])).toEqual([[a.contactId, { call_id: done.callId, recording_id: done.id, duration_seconds: 5, language: 'en' }]]);
    expect((await events(silent.callId)).some((e) => e.type === 'call.transcript_ready')).toBe(false);
  });

  it('goes only to the own WhatsApp endpoints of the workspace, and starts no rule or flow', async () => {
    const endpoint = async (t: TenantFixture, channels: string[]) => (await all(
      `INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,channels)
       SELECT account_id,created_by,url || '/' || $2::text,secret,ARRAY['call.ended'],$3::text[] FROM webhook_endpoints WHERE id=$1 RETURNING id::text AS id`,
      [t.webhookEndpointId, randomUUID(), channels]))[0].id as string;
    const mine = await endpoint(a, ['whatsapp']);
    const others = [await endpoint(a, ['instagram']), await endpoint(b, ['whatsapp'])];
    const automations = await Promise.all(EVENT_TRIGGER_TYPES.map(async (trigger) => (await all(
      "INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel) VALUES($1,$2,$3,$3,'{}',true,'whatsapp') RETURNING id::text AS id",
      [a.accountId, a.users.owner.userId, trigger]))[0].id as string));
    const flows = await Promise.all(EVENT_TRIGGER_TYPES.map(async (trigger) => {
      const { id } = (await all("INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,entry_node_id) VALUES($1,$2,$3,$3,'{}','whatsapp','start') RETURNING id::text AS id",
        [a.accountId, a.users.owner.userId, trigger]))[0];
      const [version] = await all(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
        VALUES($1,$2,1,$3,'{}','start','{}'::jsonb,'whatsapp',$4,$5) RETURNING id`, [a.accountId, id, trigger,
        JSON.stringify([{ node_key: 'start', node_type: 'start', config: { next_node_key: 'done' } }, { node_key: 'done', node_type: 'end', config: {} }]), a.users.owner.userId]);
      await all("UPDATE flows SET published_version_id=$1, status='active' WHERE id=$2", [version.id, id]);
      return id as string;
    }));
    // No such trigger exists for a rule or a flow.
    await expect(all("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'x','call_ended')", [a.accountId, a.users.owner.userId])).rejects.toThrow(/check/);

    const id = await call('completed');
    const [event] = await events(id);
    // While calling is off nothing is sent; the job of another workspace cannot read the event.
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    await run(a.accountId, event.id);
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    await run(b.accountId, event.id);
    const deliveries = () => all("SELECT tenant_id::text AS tenant_id, payload->>'endpointId' AS endpoint, payload->>'payload' AS body FROM jobs WHERE type='webhook.delivery' AND payload->>'endpointId' = ANY($1)", [[mine, ...others]]);
    expect(await deliveries()).toEqual([]);

    for (let i = 0; i < 2; i++) await run(a.accountId, event.id);
    const sent = await deliveries();
    expect(sent).toMatchObject([{ tenant_id: a.accountId, endpoint: mine }]);
    expect(JSON.parse(sent[0].body)).toMatchObject({ event: 'call.ended', channel: 'whatsapp', account_id: a.accountId, data: { call_id: id, status: 'completed' } });
    expect(await all('SELECT id FROM automation_logs WHERE automation_id = ANY($1::uuid[])', [automations])).toEqual([]);
    expect(await all('SELECT id FROM flow_runs WHERE flow_id = ANY($1::uuid[])', [flows])).toEqual([]);
  });

  it('is readable only inside its own workspace', async () => {
    const id = await call('ringing');
    const read = (t: TenantFixture) => withTenant({ accountId: t.accountId, userId: t.users.owner.userId, role: 'owner' },
      (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM domain_events WHERE subject_id=${id}::uuid`, getPrisma());
    expect(await read(a)).toHaveLength(1);
    expect(await read(b)).toEqual([]);
  });

  it("accepts 'api' as a request's source and still refuses an unknown one", async () => {
    const insert = (source: string) => write(a, `INSERT INTO whatsapp_call_permission_events(account_id,whatsapp_config_id,contact_id,kind,source,occurred_at)
      VALUES($1::uuid,$2::uuid,$3::uuid,'requested',$4,now())`, a.accountId, a.whatsappConfigId, a.contactId, source);
    await insert('api');
    await expect(insert('robot')).rejects.toThrow(/source_check/);
    expect(await all("SELECT convalidated FROM pg_constraint WHERE conname='whatsapp_call_permission_events_source_check'")).toEqual([{ convalidated: true }]);
  });
});
