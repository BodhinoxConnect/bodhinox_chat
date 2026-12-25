// v2.0-h a teammate joins a live call, on PostgreSQL with a fake Meta client: who may invite and join, who reads which
// browser description and when, hand-over and the new owner's hang-up (asked once), every way a call ends closing its
// bridge, and workspace access.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getApiCall } from '@/lib/api/v1/calls';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { runCallsSweep } from '@/lib/whatsapp/calling/sweep';
import { handleCallsChange } from '@/lib/whatsapp/calling/call-webhook';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  answerBridge, bridgeIce, bridgeSession, handOverCall, hangupAsBridgeOwner, inviteToCall, joinBridge, leaveBridge, markBridgeLive,
} from './bridge';
import { hangupCall, listActiveCalls, rejectCall, type CallMetaClient, type Member } from './call-actions';
import { CallError } from './errors';
import { startRecording } from './recordings';
import { redirectCall } from './redirect';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const [ownerA, adminA, agentA, ravi, scopedA, viewerA, ownerB] = Array.from({ length: 7 }, () => randomUUID());
const users = [ownerA, adminA, agentA, ravi, scopedA, viewerA, ownerB];
const seed = String(Date.now()).slice(-9);
const cfg: Record<string, string> = {};
let owner: pg.Client;

const m = (userId: string, role: Member['role'] = 'agent', accountId = A): Member => ({ accountId, userId, role });
const asOwner = m(ownerA, 'owner'), asAdmin = m(adminA, 'admin'), asAgent = m(agentA), asRavi = m(ravi), asB = m(ownerB, 'owner', B);

const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const row = (id: string) => one('SELECT * FROM whatsapp_calls WHERE id=$1', [id]);
const codeOf = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error) => (error instanceof CallError ? error.code : String(error)));
const online = (userId: string) => owner.query(`INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,'online',now())
  ON CONFLICT (account_id,user_id) DO UPDATE SET status='online', last_seen_at=now()`, [A, userId]);
const offline = (userId: string) => owner.query("UPDATE member_presence SET last_seen_at=now() - interval '5 minutes' WHERE account_id=$1 AND user_id=$2", [A, userId]);
const audits = (callId: string, action: string) => all('SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 AND action=$3', [A, callId, action]);

let calls = 0;
async function addCall(status: 'ringing' | 'accepted', answeredBy: string | null = null, account = A, conversation: string | null = null): Promise<string> {
  calls++;
  return (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,conversation_id,answered_by,started_at,accepted_at,last_event_at,sdp_offer)
    VALUES($1,$2,$3,'inbound',$4,$5,$6,now(),CASE WHEN $4='accepted' THEN now() END,now(),CASE WHEN $4='ringing' THEN 'v=0 offer' END) RETURNING id`,
  [account, account === A ? cfg.main : cfg.b, `wacid.v2h.bridge.${seed}.${calls}`, status, conversation, answeredBy])).id;
}
const OFFER = 'v=0 guest offer', ANSWER = 'v=0 host answer';
const ON = {
  WHATSAPP_CALLING_ENABLED: 'true', WHATSAPP_CALL_BRIDGE_ENABLED: 'true',
  WHATSAPP_CALL_TURN_URLS: 'turn:turn.example.invalid:3478', WHATSAPP_CALL_TURN_SECRET: 'test-only-turn-secret',
};
const bridgeRow = (id: string) => one('SELECT * FROM whatsapp_call_bridges WHERE id=$1', [id]);
const expire = (id: string) => owner.query("UPDATE whatsapp_call_bridges SET expires_at=now() - interval '1 second' WHERE id=$1", [id]);
const meta = (impl: () => Promise<void> = async () => {}) => {
  const fn = vi.fn(impl);
  return { fn, client: { callAction: fn } as unknown as CallMetaClient };
};
async function invited(host = agentA) {
  const call = await addCall('accepted', host);
  return { call, bridge: (await inviteToCall(m(host), call, ravi)).bridge_id };
}
async function live(host = agentA) {
  const ids = await invited(host);
  await joinBridge(asRavi, ids.bridge, OFFER);
  await answerBridge(m(host), ids.bridge, ANSWER);
  await markBridgeLive(asRavi, ids.bridge);
  return ids;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Joining a live call on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Member test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Bridge A',$2),($3,'Bridge B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'agent'),($1,$7,'viewer'),($8,$9,'owner')`,
    [A, ownerA, adminA, agentA, ravi, scopedA, viewerA, B, ownerB]);
    for (const [key, account, user] of [['main', A, ownerA], ['other', A, ownerA], ['b', B, ownerB]]) {
      const phone = `${key}B${seed}`;
      cfg[key] = (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
        VALUES($1,$2,$3,$4,$5,$6,'connected',now()) RETURNING id`, [account, user, phone, `9${phone}`, encrypt('test-only-token'), encrypt('test-only-verify')])).id;
      await owner.query("INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')", [account, cfg[key]]);
    }
    // scopedA may only use the other number.
    await owner.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedA]);
    await owner.query('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, scopedA, cfg.other]);
    await owner.query("INSERT INTO profiles(user_id,full_name,email,account_id,account_role) VALUES($1::uuid,'Ravi',$1::uuid::text || '@example.invalid',$2,'agent') ON CONFLICT (user_id) DO UPDATE SET full_name=EXCLUDED.full_name", [ravi, A]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    Object.assign(process.env, ON);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await owner.query("UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL, sdp_answer=NULL, ended_at=now() WHERE account_id=ANY($1::uuid[]) AND status IN ('ringing','accepted')", [[A, B]]);
    await owner.query("DELETE FROM role_permission_restrictions WHERE account_id=$1 AND permission='calls.use'", [A]);
    for (const id of users.slice(0, 6)) await online(id);
  });
  afterEach(() => { for (const key of Object.keys(ON)) delete process.env[key]; vi.restoreAllMocks(); });

  it('only the member on a live call invites, and only someone who could take it', async () => {
    const call = await addCall('accepted', agentA);
    expect(await codeOf(inviteToCall(asOwner, call, ravi))).toBe('not_found');
    expect(await codeOf(inviteToCall(asB, call, ravi))).toBe('not_found');
    for (const id of [agentA, scopedA, viewerA, ownerB]) expect(await codeOf(inviteToCall(asAgent, call, id)), id).toBe('target_unavailable');
    await offline(ravi);
    expect(await codeOf(inviteToCall(asAgent, call, ravi))).toBe('target_unavailable');
    await online(ravi);
    const ringing = await addCall('ringing', agentA);
    expect(await codeOf(inviteToCall(asAgent, ringing, ravi))).toBe('not_found');
    const { bridge_id } = await inviteToCall(asAgent, call, ravi);
    expect(await bridgeRow(bridge_id)).toMatchObject({ status: 'invited', host_user_id: agentA, guest_user_id: ravi, owner_user_id: agentA });
    expect(await audits(call, 'whatsapp.call_bridge_invited')).toEqual([{ user_id: agentA, metadata: { to: ravi } }]);
  });

  it('one guest per call and one call per guest; an expired invite is dead and no longer in the way', async () => {
    const { call, bridge } = await invited();
    expect(await codeOf(inviteToCall(asAgent, call, adminA))).toBe('bridge_exists');
    const second = await addCall('accepted', ownerA);
    expect(await codeOf(inviteToCall(asOwner, second, ravi))).toBe('bridge_exists');
    await expire(bridge);
    expect(await codeOf(joinBridge(asRavi, bridge, OFFER))).toBe('bridge_expired');
    expect(await codeOf(bridgeIce(asRavi, bridge))).toBe('bridge_expired');
    expect((await bridgeSession(asAgent, bridge)).status).toBe('expired');
    const { bridge_id } = await inviteToCall(asOwner, second, ravi);
    expect([(await bridgeRow(bridge)).status, (await bridgeRow(bridge_id)).status]).toEqual(['expired', 'invited']);
    // Two at once for the same guest: the index lets one in.
    await leaveBridge(asOwner, bridge_id);
    const results = await Promise.all([codeOf(inviteToCall(asOwner, second, ravi)), codeOf(inviteToCall(asAgent, call, ravi))]);
    expect(results.sort()).toEqual(['bridge_exists', 'ok']);
  });

  it('an answer that ran out cannot go live', async () => {
    const { bridge } = await invited();
    await joinBridge(asRavi, bridge, OFFER);
    await answerBridge(asAgent, bridge, ANSWER);
    await expire(bridge);
    expect(await codeOf(markBridgeLive(asRavi, bridge))).toBe('bridge_state');
    expect((await bridgeRow(bridge)).status).toBe('answered');
  });

  it('a bridge left open by a call that was ended past the trigger is closed by the next invite', async () => {
    const { call, bridge } = await live();
    await owner.query('ALTER TABLE whatsapp_calls DISABLE TRIGGER whatsapp_calls_close_bridges');
    try {
      await owner.query("UPDATE whatsapp_calls SET status='completed', ended_at=now() WHERE id=$1", [call]);
    } finally {
      await owner.query('ALTER TABLE whatsapp_calls ENABLE TRIGGER whatsapp_calls_close_bridges');
    }
    expect((await bridgeRow(bridge)).status).toBe('live');
    const second = await addCall('accepted', ownerA);
    expect(await codeOf(inviteToCall(asOwner, second, ravi))).toBe('ok');
    expect(await bridgeRow(bridge)).toMatchObject({ status: 'ended', ended_at: expect.any(Date) });
  });

  it('each description is read by one member, in one step, and is gone once the bridge is live', async () => {
    const { call, bridge } = await invited();
    expect(await codeOf(answerBridge(asAgent, bridge, ANSWER))).toBe('bridge_state');
    expect(await codeOf(markBridgeLive(asRavi, bridge))).toBe('bridge_state');
    expect(await codeOf(joinBridge(asAgent, bridge, OFFER))).toBe('not_found');
    await joinBridge(asRavi, bridge, OFFER);
    expect(await codeOf(joinBridge(asRavi, bridge, OFFER))).toBe('bridge_expired');
    expect(await bridgeSession(asAgent, bridge)).toEqual({ status: 'joining', role: 'host', handed_over: false, sdp_offer: OFFER, sdp_answer: null });
    expect(await bridgeSession(asRavi, bridge)).toMatchObject({ role: 'guest', sdp_offer: null, sdp_answer: null });
    expect(await codeOf(answerBridge(asRavi, bridge, ANSWER))).toBe('not_found');
    await answerBridge(asAgent, bridge, ANSWER);
    expect(await codeOf(answerBridge(asAgent, bridge, ANSWER))).toBe('bridge_state');
    expect(await bridgeSession(asAgent, bridge)).toMatchObject({ status: 'answered', sdp_offer: null, sdp_answer: null });
    expect(await bridgeSession(asRavi, bridge)).toMatchObject({ status: 'answered', sdp_offer: null, sdp_answer: ANSWER });
    await markBridgeLive(asRavi, bridge);
    await markBridgeLive(asRavi, bridge);
    expect(await bridgeRow(bridge)).toMatchObject({ status: 'live', sdp_offer: null, sdp_answer: null });
    expect(await audits(call, 'whatsapp.call_bridge_joined')).toHaveLength(1);
    expect((await bridgeIce(asRavi, bridge)).at(-1)).toMatchObject({ urls: ['turn:turn.example.invalid:3478'], credential: expect.any(String) });
  });

  it('a third member, even the owner, and another workspace get not_found everywhere', async () => {
    const { bridge } = await live();
    const { client, fn } = meta();
    for (const other of [asOwner, asAdmin, asB]) {
      for (const action of [() => bridgeSession(other, bridge), () => bridgeIce(other, bridge), () => joinBridge(other, bridge, OFFER),
        () => answerBridge(other, bridge, ANSWER), () => markBridgeLive(other, bridge), () => leaveBridge(other, bridge),
        () => hangupAsBridgeOwner(other, bridge, client)]) expect(await codeOf(action())).toBe('not_found');
    }
    expect((await bridgeRow(bridge)).status).toBe('live');
    expect(fn).not.toHaveBeenCalled();
  });

  it('a guest who lost access to calls cannot join', async () => {
    const { bridge } = await invited(agentA);
    await owner.query("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'agent','calls.use')", [A]);
    expect(await codeOf(joinBridge(asRavi, bridge, OFFER))).not.toBe('ok');
    expect((await bridgeRow(bridge)).status).toBe('invited');
  });

  it('leaving: the guest declines an invite, either side ends a live bridge, the call goes on', async () => {
    const first = await invited();
    await leaveBridge(asRavi, first.bridge);
    expect((await bridgeRow(first.bridge)).status).toBe('declined');
    const { bridge_id } = await inviteToCall(asAgent, first.call, ravi);
    await joinBridge(asRavi, bridge_id, OFFER);
    await leaveBridge(asAgent, bridge_id);
    await leaveBridge(asAgent, bridge_id);
    expect(await bridgeRow(bridge_id)).toMatchObject({ status: 'ended', sdp_offer: null });
    expect((await row(first.call)).status).toBe('accepted');
  });

  it('hand-over by the host of a live bridge only; the new owner ends the call, asking Meta once', async () => {
    const { call, bridge } = await live();
    const ok = meta();
    expect(await codeOf(hangupAsBridgeOwner(asRavi, bridge, ok.client))).toBe('not_found');
    expect(await codeOf(handOverCall(asRavi, call))).toBe('bridge_state');
    expect(await codeOf(handOverCall(asB, call))).toBe('not_found');
    await handOverCall(asAgent, call);
    expect(await codeOf(handOverCall(asAgent, call))).toBe('bridge_state');
    expect(await bridgeRow(bridge)).toMatchObject({ owner_user_id: ravi, handed_over_at: expect.any(Date) });
    expect(await audits(call, 'whatsapp.call_handed_over')).toEqual([{ user_id: agentA, metadata: { to: ravi } }]);
    expect(await codeOf(hangupAsBridgeOwner(asAgent, bridge, ok.client))).toBe('not_found');
    expect(ok.fn).not.toHaveBeenCalled();

    const unclear = meta(async () => { throw new Error('socket hang up'); });
    expect(await hangupAsBridgeOwner(asRavi, bridge, unclear.client)).toEqual({ status: 'uncertain' });
    expect(unclear.fn).toHaveBeenCalledTimes(1);
    expect((await row(call)).status).toBe('accepted');
    expect(await hangupAsBridgeOwner(asRavi, bridge, ok.client)).toEqual({ status: 'ending' });
    expect(ok.fn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'terminate' }));
  });

  it('a teammate taken off the call while ending it does not end it', async () => {
    const { call, bridge } = await live();
    await handOverCall(asAgent, call);
    // Removed while Meta was being asked: the refusal does not close the call either.
    const gone = meta(async () => {
      await leaveBridge(asAgent, bridge);
      throw new MetaApiError('Meta API error: 400', { httpStatus: 400, code: 138006 });
    });
    expect(await hangupAsBridgeOwner(asRavi, bridge, gone.client)).toEqual({ status: 'released' });
    expect((await row(call)).status).toBe('accepted');
    expect(await audits(call, 'whatsapp.call_handed_back')).toEqual([{ user_id: agentA, metadata: { to: agentA } }]);
    // Removed after the first check: Meta is not asked.
    const ok = meta();
    expect(await codeOf(hangupCall(asRavi, call, ok.client, { bridgeOwner: true }))).toBe('not_found');
    expect(ok.fn).not.toHaveBeenCalled();
  });

  it('a hang-up Meta refuses (the call is over there) closes the call and its bridge', async () => {
    const { call, bridge } = await live();
    await handOverCall(asAgent, call);
    const gone = meta(async () => { throw new MetaApiError('Meta API error: 400', { httpStatus: 400, code: 138006 }); });
    expect((await hangupAsBridgeOwner(asRavi, bridge, gone.client)).status).not.toBe('uncertain');
    expect([(await row(call)).status, (await bridgeRow(bridge)).status]).toEqual(['unknown', 'ended']);
  });

  it('the terminate webhook and the sweep close the bridge with the call, from any step', async () => {
    const first = await live();
    const metaId = (await row(first.call)).meta_call_id;
    const contact = (await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Caller') RETURNING id", [A, ownerA, `+9199${seed.slice(-8)}`])).id as string;
    const phoneNumberId = (await one('SELECT phone_number_id FROM whatsapp_config WHERE id=$1', [cfg.main])).phone_number_id;
    await handleCallsChange({ accountId: A, phoneNumberId, value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId },
      calls: [{ id: metaId, from: `9199${seed.slice(-8)}`, to: '1555', direction: 'USER_INITIATED', event: 'terminate', status: 'COMPLETED', timestamp: String(Math.floor(Date.now() / 1000)), duration: 5 }],
    } }, async () => contact);
    expect((await row(first.call)).status).toBe('completed');
    expect(await bridgeRow(first.bridge)).toMatchObject({ status: 'ended', ended_at: expect.any(Date) });

    const second = await invited();
    await owner.query("UPDATE whatsapp_calls SET started_at=now() - interval '3 days', accepted_at=now() - interval '3 days', last_event_at=now() - interval '3 days', updated_at=now() - interval '3 days' WHERE id=$1", [second.call]);
    await runCallsSweep(A);
    expect((await row(second.call)).status).not.toBe('accepted');
    expect((await bridgeRow(second.bridge)).status).toBe('expired');
  });

  it('sent, joined, handed over and ended by the teammate: one event per step, the answering member throughout, only their tab may record', async () => {
    const call = await addCall('ringing');
    await redirectCall(asAdmin, call, { userIds: [agentA] });
    await owner.query("UPDATE whatsapp_calls SET status='accepted', answered_by=$2, accepted_at=now(), sdp_offer=NULL WHERE id=$1", [call, agentA]);
    const { bridge_id: bridge } = await inviteToCall(asAgent, call, ravi);
    await joinBridge(asRavi, bridge, OFFER);
    await answerBridge(asAgent, bridge, ANSWER);
    await markBridgeLive(asRavi, bridge);
    await owner.query(`INSERT INTO whatsapp_call_recording_settings(account_id,mode,retention_days,consent_confirmed_at,consent_confirmed_by)
      VALUES($1,'all',30,now(),$2) ON CONFLICT (account_id) DO UPDATE SET mode='all'`, [A, ownerA]);
    const webm = { mimeType: 'audio/webm' as const, manual: true };
    const recorded = (member: Member) => startRecording(member, call, webm).then(() => 'ok', (error: { code?: string }) => error.code);
    expect(await recorded(asRavi)).toBe('not_found');
    await handOverCall(asAgent, call);
    // Leading the call does not let the teammate record it, and a workspace that turned recording off is not recorded.
    expect(await recorded(asRavi)).toBe('not_found');
    await owner.query("UPDATE whatsapp_call_recording_settings SET mode='off' WHERE account_id=$1", [A]);
    expect(await startRecording(asAgent, call, webm)).toEqual({ recording: false, reason: 'off' });
    expect(await getApiCall(A, call)).toMatchObject({ status: 'accepted', answered_by_user_id: agentA, has_recording: false });

    expect(await hangupAsBridgeOwner(asRavi, bridge, meta().client)).toEqual({ status: 'ending' });
    const { phone_number_id: phoneNumberId } = await one('SELECT phone_number_id FROM whatsapp_config WHERE id=$1', [cfg.main]);
    const caller = (await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Second caller') RETURNING id", [A, ownerA, `+9188${seed.slice(-8)}`])).id as string;
    const end = { accountId: A, phoneNumberId, value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId },
      calls: [{ id: (await row(call)).meta_call_id, from: `9188${seed.slice(-8)}`, to: '1555', direction: 'USER_INITIATED', event: 'terminate', status: 'COMPLETED', timestamp: String(Math.floor(Date.now() / 1000)), duration: 5 }],
    } };
    await handleCallsChange(end, async () => caller);
    await handleCallsChange(end, async () => caller);
    const events = await all("SELECT type, data->>'answered_by_user_id' AS answered_by, data->>'status' AS status FROM domain_events WHERE account_id=$1 AND data->>'call_id'=$2 ORDER BY occurred_at, id", [A, call]);
    expect(events).toHaveLength(3);
    expect(events).toEqual(expect.arrayContaining([
      { type: 'call.ringing', answered_by: null, status: 'ringing' },
      { type: 'call.answered', answered_by: agentA, status: 'accepted' },
      { type: 'call.ended', answered_by: agentA, status: 'completed' },
    ]));
    expect(await getApiCall(A, call)).toMatchObject({ status: 'completed', answered_by_user_id: agentA, duration_seconds: 5 });
  });

  it('a declined call closes a bridge too, and the database refuses a description in the wrong step', async () => {
    const { call, bridge } = await invited();
    await expect(owner.query("UPDATE whatsapp_call_bridges SET sdp_offer='v=0' WHERE id=$1", [bridge])).rejects.toThrow(/sdp_offer_step/);
    await expect(owner.query("UPDATE whatsapp_call_bridges SET sdp_answer='v=0' WHERE id=$1", [bridge])).rejects.toThrow(/sdp_answer_step/);
    await owner.query("UPDATE whatsapp_calls SET status='ringing', answered_by=NULL, accepted_at=NULL, sdp_offer='v=0' WHERE id=$1", [call]);
    expect((await bridgeRow(bridge)).status).toBe('invited');
    await rejectCall(asAgent, call, meta().client);
    expect([(await row(call)).status, (await bridgeRow(bridge)).status]).toEqual(['rejected', 'expired']);
  });

  it('the active poll shows the invite to the guest, then the bridge to both, and nothing while the switch is off', async () => {
    const { call, bridge } = await invited();
    expect(await listActiveCalls(asRavi)).toMatchObject({ bridge_enabled: true, invites: [{ bridge_id: bridge, call: { id: call } }], bridges: [] });
    expect(await listActiveCalls(asAgent)).toMatchObject({ invites: [], bridges: [{ bridge_id: bridge, role: 'host', status: 'invited', peer: { id: ravi, name: 'Ravi' } }] });
    expect(await listActiveCalls(asOwner)).toMatchObject({ bridge_enabled: true, invites: [], bridges: [] });
    await joinBridge(asRavi, bridge, OFFER);
    const guest = await listActiveCalls(asRavi);
    expect(guest).toMatchObject({ invites: [], bridges: [{ bridge_id: bridge, call_id: call, role: 'guest', handed_over: false, call: { id: call } }] });
    expect(JSON.stringify(guest)).not.toContain(OFFER);
    for (const key of ['WHATSAPP_CALL_BRIDGE_ENABLED', 'WHATSAPP_CALL_TURN_SECRET']) {
      Object.assign(process.env, ON);
      delete process.env[key];
      expect(await listActiveCalls(asRavi), key).toMatchObject({ enabled: true, bridge_enabled: false, invites: [], bridges: [] });
    }
  });

  it('the teammate is told that the call is being recorded, before and after joining (fix-j)', async () => {
    const { call, bridge } = await invited();
    const poll = async (member: Member) => {
      const active = await listActiveCalls(member);
      if (!active.enabled) throw new Error('calling is off');
      return active;
    };
    const record = (account: string, callId: string, userId: string) => owner.query(
      "INSERT INTO whatsapp_call_recordings(account_id,call_id,recorded_by,mime_type) VALUES($1,$2,$3,'audio/webm')", [account, callId, userId]);
    try {
      process.env.WHATSAPP_CALL_RECORDING_ENABLED = 'true';
      await record(B, await addCall('accepted', ownerB, B), ownerB);
      expect((await poll(asRavi)).invites[0].recording).toBe(false);
      await record(A, call, agentA);
      expect((await poll(asRavi)).invites[0]).toMatchObject({ bridge_id: bridge, recording: true });
      await joinBridge(asRavi, bridge, OFFER);
      const joined = await poll(asRavi);
      expect(joined.bridges[0]).toMatchObject({ bridge_id: bridge, role: 'guest', recording: true });
      expect(JSON.stringify(joined)).not.toContain(OFFER);
      delete process.env.WHATSAPP_CALL_RECORDING_ENABLED;
      expect((await poll(asRavi)).bridges[0].recording).toBe(false);
      process.env.WHATSAPP_CALL_RECORDING_ENABLED = 'true';
      await owner.query("UPDATE whatsapp_call_recordings SET status='processing', ended_at=now() WHERE account_id=$1 AND call_id=$2", [A, call]);
      expect((await poll(asRavi)).bridges[0].recording).toBe(false);
    } finally {
      delete process.env.WHATSAPP_CALL_RECORDING_ENABLED;
    }
  });

  it('the table is closed to the app role and to other workspaces, and logs carry no description', async () => {
    const { bridge } = await live();
    await expect(withTenant({ accountId: A, userId: ownerA }, (tx) => tx.$queryRaw`SELECT id FROM whatsapp_call_bridges`)).rejects.toThrow(/permission denied/);
    await expect(withTenant({ accountId: A, userId: ownerA }, (tx) => tx.$queryRaw`SELECT ring_user_ids FROM whatsapp_calls`)).rejects.toThrow(/permission denied/);
    const worker = new pg.Client({ connectionString: workerUrl });
    await worker.connect();
    try {
      for (const [account, count] of [[A, 1], [B, 0]] as const) {
        await worker.query('BEGIN');
        await worker.query("SELECT set_config('app.account_id', $1, true)", [account]);
        expect((await worker.query('SELECT id FROM whatsapp_call_bridges WHERE id=$1', [bridge])).rows).toHaveLength(count);
        await worker.query('ROLLBACK');
      }
    } finally {
      await worker.end();
    }
    expect(await one("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='whatsapp_call_bridges'")).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(logged).toContain(bridge);
    expect(logged).not.toMatch(/v=0|turn-secret|Ravi/);
  });
});
