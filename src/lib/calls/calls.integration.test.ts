// v2.0-b answering calls on PostgreSQL with a fake Meta client: the claim race, stale claims, the answer intent
// (recorded before Meta, never re-sent when unclear), refused accepts, the terminate webhook and the sweep after an
// unclear accept, decline (recorded and audited before Meta), hang-up, number and workspace access, the ring list
// and the SDP column grant.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { GET as activeRoute } from '@/app/api/calls/active/route';
import { withTenant } from '@/lib/db/tenant';
import { withDryRun } from '@/lib/runtime/dry-run-guard';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { handleCallsChange } from '@/lib/whatsapp/calling/call-webhook';
import { runCallsSweep } from '@/lib/whatsapp/calling/sweep';
import {
  answerCall, claimCall, hangupCall, listActiveCalls, rejectCall, releaseClaim, type CallMetaClient, type Member,
} from './call-actions';
import { CallError } from './errors';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), scopedA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const extraAgents = Array.from({ length: 5 }, () => randomUUID());
const users = [ownerA, adminA, agentA, scopedA, viewerA, ownerB, ...extraAgents];
const maskedAgent = extraAgents[0];
const seed = String(Date.now()).slice(-9);
const customer = `9197${seed.slice(-8)}`;
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const ANSWER = 'v=0\r\no=- 3 4 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AA:BB\r\n';
const cfg: Record<string, string> = {};
let owner: pg.Client;
let contactA: string;
let conversationA: string;

const m = (userId: string, role: Member['role'] = 'agent', accountId = A): Member => ({ accountId, userId, role });
const asOwner = m(ownerA, 'owner'), asAdmin = m(adminA, 'admin'), asAgent = m(agentA), asScoped = m(scopedA), asViewer = m(viewerA, 'viewer');
const asB = m(ownerB, 'owner', B);
const eligible = [asOwner, asAdmin, asAgent, ...extraAgents.map((id) => m(id))];

const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const row = (id: string) => one('SELECT * FROM whatsapp_calls WHERE id=$1', [id]);

let calls = 0;
async function ringing(options: { account?: string; number?: string; conversation?: string | null; contact?: string | null; ageSeconds?: number } = {}) {
  calls++;
  const account = options.account ?? A;
  return (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,
      started_at,last_event_at,sdp_offer)
    VALUES($1,$2,$3,'inbound','ringing',$4,$5,now() - make_interval(secs => $6),now() - make_interval(secs => $6),$7) RETURNING id`,
  [account, options.number ?? (account === A ? cfg.main : cfg.b), `wacid.v2b.${seed}.${calls}`,
    options.contact === undefined ? (account === A ? contactA : null) : options.contact,
    options.conversation === undefined ? null : options.conversation, options.ageSeconds ?? 0, OFFER])).id as string;
}

function fakeMeta(impl: (args: Parameters<CallMetaClient['callAction']>[0]) => Promise<void> = async () => {}) {
  const fn = vi.fn(impl);
  return { client: { callAction: fn } as CallMetaClient, fn };
}
const refused = () => new MetaApiError('Meta API error: 400', { httpStatus: 400, code: 138006 });
const codeOf = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error) => (error instanceof CallError ? error.code : String(error)));

const callsValue = (metaCallId: string, call: Record<string, unknown>) => ({
  messaging_product: 'whatsapp', metadata: { phone_number_id: `81${seed}` },
  contacts: [{ profile: { name: 'Caller' }, wa_id: customer }],
  calls: [{ id: metaCallId, from: customer, to: '1555', direction: 'USER_INITIATED', ...call }],
});

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Answering WhatsApp calls on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Answer test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Answer A',$2),($3,'Answer B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'agent'),($1,$6,'viewer'),($7,$8,'owner')`,
    [A, ownerA, adminA, agentA, scopedA, viewerA, B, ownerB]);
    for (const id of extraAgents) await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, id]);
    await owner.query('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [A, maskedAgent]);
    const addNumber = async (key: string, account: string, user: string, phoneNumberId: string, gone = false) => {
      cfg[key] = (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,now()) RETURNING id`,
      [account, user, phoneNumberId, `9${phoneNumberId}`, gone ? '' : encrypt('test-only-token'), encrypt('test-only-verify'), gone ? 'disconnected' : 'connected'])).id;
      await owner.query("INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state) VALUES($1,$2,true,'applied')", [account, cfg[key]]);
    };
    await addNumber('main', A, ownerA, `81${seed}`);
    await addNumber('other', A, ownerA, `82${seed}`);
    await addNumber('gone', A, ownerA, `83${seed}`, true);
    await addNumber('b', B, ownerB, `84${seed}`);
    await owner.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedA]);
    await owner.query('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, scopedA, cfg.other]);
    contactA = (await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha Caller') RETURNING id", [A, ownerA, `+${customer}`])).id;
    conversationA = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [A, ownerA, contactA, cfg.main, agentA])).id;
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    process.env.WHATSAPP_CALLING_ENABLED = 'true';
    // Each case starts with no live call, no presence and no restriction.
    await owner.query(`UPDATE whatsapp_calls SET status='missed', sdp_offer=NULL, sdp_answer=NULL, ended_at=now()
      WHERE account_id=ANY($1::uuid[]) AND status IN ('ringing','accepted')`, [[A, B]]);
    await owner.query('DELETE FROM member_presence WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await owner.query("DELETE FROM role_permission_restrictions WHERE account_id=$1 AND permission='calls.use'", [A]);
  });
  afterEach(() => { delete process.env.WHATSAPP_CALLING_ENABLED; vi.restoreAllMocks(); });

  it('(1) claim race: exactly one of eight members gets the offer; the winner may claim again', async () => {
    const id = await ringing();
    const results = await Promise.allSettled(eligible.map((member) => claimCall(member, id)));
    const winners = results.flatMap((r, i) => (r.status === 'fulfilled' ? [i] : []));
    expect(winners).toHaveLength(1);
    expect(results[winners[0]]).toEqual({ status: 'fulfilled', value: { sdpOffer: OFFER } });
    for (const r of results) if (r.status === 'rejected') expect((r.reason as CallError).code).toBe('claimed');
    const winner = eligible[winners[0]];
    expect((await row(id)).answered_by).toBe(winner.userId);
    expect(await claimCall(winner, id)).toEqual({ sdpOffer: OFFER });
  });

  it('(2) a stale claim can be taken over, a dispatched one cannot; release clears a claim until the answer is recorded', async () => {
    const id = await ringing();
    await claimCall(asAgent, id);
    expect(await codeOf(claimCall(asAdmin, id))).toBe('claimed');
    await owner.query("UPDATE whatsapp_calls SET updated_at=now() - interval '20 seconds' WHERE id=$1", [id]);
    expect(await claimCall(asAdmin, id)).toEqual({ sdpOffer: OFFER });
    expect(await releaseClaim(asAgent, id)).toEqual({ released: false });
    expect(await releaseClaim(asAdmin, id)).toEqual({ released: true });
    expect((await row(id)).answered_by).toBeNull();
    await claimCall(asAgent, id);
    await owner.query("UPDATE whatsapp_calls SET sdp_answer=$2, updated_at=now() - interval '20 seconds' WHERE id=$1", [id, ANSWER]);
    expect(await codeOf(claimCall(asAdmin, id))).toBe('claimed');
    expect(await releaseClaim(asAgent, id)).toEqual({ released: false });
  });

  it('(3) answer: intent before Meta; ok accepts; refused rings again; uncertain is never re-sent', async () => {
    const ok = await ringing();
    await claimCall(asAgent, ok);
    const okMeta = fakeMeta(async (args) => {
      const seen = await row(ok);
      expect([seen.sdp_answer, seen.answered_by, seen.status]).toEqual([ANSWER, agentA, 'ringing']);
      expect(args).toMatchObject({ action: 'accept', sdpAnswer: ANSWER, accessToken: 'test-only-token', phoneNumberId: `81${seed}` });
    });
    const accepted = await answerCall(asAgent, ok, ANSWER, okMeta.client);
    expect(accepted.status).toBe('accepted');
    expect(okMeta.fn).toHaveBeenCalledTimes(1);
    const okRow = await row(ok);
    expect(okRow).toMatchObject({ status: 'accepted', answered_by: agentA, sdp_offer: null, sdp_answer: null });
    expect(okRow.accepted_at).not.toBeNull();

    const no = await ringing();
    await claimCall(asAgent, no);
    const noMeta = fakeMeta(async () => { throw refused(); });
    const error = await answerCall(asAgent, no, ANSWER, noMeta.client).catch((e) => e);
    expect(error).toMatchObject({ code: 'refused', status: 409, metaErrorCode: 138006 });
    expect(await row(no)).toMatchObject({ status: 'ringing', answered_by: null, sdp_answer: null });
    expect(await claimCall(asAdmin, no)).toEqual({ sdpOffer: OFFER });

    const unclear = await ringing();
    await claimCall(asAgent, unclear);
    const unclearMeta = fakeMeta(async () => { throw new Error('timeout'); });
    expect(await answerCall(asAgent, unclear, ANSWER, unclearMeta.client)).toEqual({ status: 'uncertain' });
    expect(await row(unclear)).toMatchObject({ status: 'ringing', answered_by: agentA, sdp_answer: ANSWER });
    expect(await codeOf(answerCall(asAgent, unclear, ANSWER, unclearMeta.client))).toBe('already_answering');
    expect(unclearMeta.fn).toHaveBeenCalledTimes(1);
    expect(await codeOf(claimCall(asAdmin, unclear))).toBe('claimed');
    expect(await codeOf(answerCall(asAdmin, unclear, ANSWER, unclearMeta.client))).toBe('not_claimed');
  });

  it('(4) an unclear accept settled by the terminate webhook: picked up -> completed, else missed', async () => {
    const resolver = async () => contactA;
    for (const pickedUp of [true, false]) {
      const id = await ringing();
      await claimCall(asAgent, id);
      await answerCall(asAgent, id, ANSWER, fakeMeta(async () => { throw new Error('timeout'); }).client);
      const metaId = (await row(id)).meta_call_id;
      const start = Math.floor(Date.now() / 1000) - 30;
      const extra = pickedUp ? { start_time: String(start), end_time: String(start + 25), duration: 25 } : {};
      await handleCallsChange({ accountId: A, phoneNumberId: `81${seed}`, value: callsValue(metaId, {
        event: 'terminate', timestamp: String(start + 25), status: 'Completed', ...extra,
      }) }, resolver);
      const settled = await row(id);
      const alerts = await all("SELECT user_id::text AS user_id FROM notifications WHERE account_id=$1 AND dedupe_key=$2", [A, `call:${id}:missed`]);
      if (pickedUp) {
        expect(settled).toMatchObject({ status: 'completed', answered_by: agentA, duration_seconds: 25, sdp_offer: null, sdp_answer: null });
        expect(settled.accepted_at.getTime()).toBe(start * 1000);
        expect(alerts).toEqual([]);
      } else {
        expect(settled).toMatchObject({ status: 'missed', answered_by: null, sdp_offer: null, sdp_answer: null });
        expect(alerts.map((a) => a.user_id).sort()).toEqual([ownerA, adminA, agentA, scopedA, ...extraAgents].filter((u) => u !== scopedA).sort());
      }
    }
  });

  it('(5) sweep: a dispatched accept is never missed and becomes unknown after 4 hours; a bare claim is missed', async () => {
    const dispatched = await ringing({ ageSeconds: 200 });
    const old = await ringing({ ageSeconds: 5 * 3600 });
    const claimed = await ringing({ ageSeconds: 200 });
    await owner.query('UPDATE whatsapp_calls SET answered_by=$2, sdp_answer=$3 WHERE id=ANY($1::uuid[])', [[dispatched, old], agentA, ANSWER]);
    await owner.query('UPDATE whatsapp_calls SET answered_by=$2 WHERE id=$1', [claimed, agentA]);
    await runCallsSweep(A);
    expect(await row(dispatched)).toMatchObject({ status: 'ringing', sdp_answer: ANSWER });
    expect(await row(old)).toMatchObject({ status: 'unknown', ended_by: 'sweep', sdp_answer: null, answered_by: agentA });
    expect(await all('SELECT id FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2', [A, `call:${old}:%`])).toEqual([]);
    expect(await row(claimed)).toMatchObject({ status: 'missed', answered_by: null });
  });

  it('(6) decline is recorded and audited before Meta; a later terminate changes nothing', async () => {
    const id = await ringing();
    const meta = fakeMeta(async (args) => {
      expect(await row(id)).toMatchObject({ status: 'rejected', sdp_offer: null, sdp_answer: null, answered_by: null });
      expect(args.action).toBe('reject');
    });
    expect(await rejectCall(asAgent, id, meta.client)).toEqual({ status: 'rejected', meta: 'ok' });
    expect(await all('SELECT user_id::text AS user_id, action, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2', [A, id]))
      .toEqual([{ user_id: agentA, action: 'whatsapp.call_rejected', metadata: {} }]);
    const before = await row(id);
    await handleCallsChange({ accountId: A, phoneNumberId: `81${seed}`, value: callsValue(before.meta_call_id, {
      event: 'terminate', timestamp: String(Math.floor(Date.now() / 1000)), status: 'Completed',
    }) }, async () => contactA);
    expect((await row(id)).updated_at).toEqual(before.updated_at);
    expect(await all('SELECT id FROM notifications WHERE account_id=$1 AND dedupe_key=$2', [A, `call:${id}:missed`])).toEqual([]);

    const unclear = await ringing();
    const unclearMeta = fakeMeta(async () => { throw new Error('timeout'); });
    expect(await rejectCall(asAgent, unclear, unclearMeta.client)).toEqual({ status: 'rejected', meta: 'uncertain' });
    expect((await row(unclear)).status).toBe('rejected');
    expect(unclearMeta.fn).toHaveBeenCalledTimes(1);

    const taken = await ringing();
    await claimCall(asAdmin, taken);
    expect(await codeOf(rejectCall(asAgent, taken, fakeMeta().client))).toBe('claimed');
    expect(await codeOf(rejectCall(asAgent, id, fakeMeta().client))).toBe('ended');
  });

  it('(7) hang-up: only the answerer, Meta once, idempotent when ended, release before dispatch', async () => {
    const id = await ringing();
    await claimCall(asAgent, id);
    await answerCall(asAgent, id, ANSWER, fakeMeta().client);
    const other = fakeMeta();
    expect(await codeOf(hangupCall(asAdmin, id, other.client))).toBe('not_found');
    expect(other.fn).not.toHaveBeenCalled();
    const meta = fakeMeta();
    expect(await hangupCall(asAgent, id, meta.client)).toEqual({ status: 'ending' });
    expect(meta.fn).toHaveBeenCalledTimes(1);
    expect(meta.fn.mock.calls[0][0].action).toBe('terminate');
    expect(await hangupCall(asAgent, id, fakeMeta(async () => { throw new Error('reset'); }).client)).toEqual({ status: 'uncertain' });

    await owner.query("UPDATE whatsapp_calls SET status='completed', sdp_offer=NULL, sdp_answer=NULL, ended_at=now() WHERE id=$1", [id]);
    const ended = fakeMeta();
    expect(await hangupCall(asAgent, id, ended.client)).toEqual({ status: 'ended' });
    expect(ended.fn).not.toHaveBeenCalled();

    const claimed = await ringing();
    await claimCall(asAgent, claimed);
    const none = fakeMeta();
    expect(await hangupCall(asAgent, claimed, none.client)).toEqual({ status: 'released' });
    expect(none.fn).not.toHaveBeenCalled();
    expect((await row(claimed)).answered_by).toBeNull();
  });

  it('(7b) a refused hang-up: unclear while the accept may be on its way, closed once the call is certainly over', async () => {
    const no = () => fakeMeta(async () => { throw refused(); });
    const timeout = () => fakeMeta(async () => { throw new Error('timeout'); });
    const closed = { status: 'unknown', ended_by: null, sdp_offer: null, sdp_answer: null, answered_by: agentA };

    // Accept still on its way (or unclear): End stays available; once it can no longer be running the row is closed.
    const unclear = await ringing();
    await claimCall(asAgent, unclear);
    await answerCall(asAgent, unclear, ANSWER, timeout().client);
    const first = no();
    expect(await hangupCall(asAgent, unclear, first.client)).toEqual({ status: 'uncertain' });
    expect(first.fn).toHaveBeenCalledTimes(1);
    expect(await row(unclear)).toMatchObject({ status: 'ringing', sdp_answer: ANSWER, answered_by: agentA });
    await owner.query("UPDATE whatsapp_calls SET updated_at=now() - interval '40 seconds' WHERE id=$1", [unclear]);
    expect(await hangupCall(asAgent, unclear, no().client)).toEqual({ status: 'ended' });
    expect(await row(unclear)).toMatchObject(closed);

    // The accept lands while Meta refuses the terminate: the call is live, so nothing is closed.
    const raced = await ringing();
    await claimCall(asAgent, raced);
    await answerCall(asAgent, raced, ANSWER, timeout().client);
    const racing = fakeMeta(async () => {
      await owner.query("UPDATE whatsapp_calls SET status='accepted', accepted_at=now(), sdp_offer=NULL, sdp_answer=NULL WHERE id=$1", [raced]);
      throw refused();
    });
    expect(await hangupCall(asAgent, raced, racing.client)).toEqual({ status: 'uncertain' });
    expect((await row(raced)).status).toBe('accepted');

    // An expired token or a rate limit says nothing about the call.
    for (const error of [new MetaApiError('x', { httpStatus: 401, code: 190 }), new MetaApiError('x', { httpStatus: 400, code: 80007 })]) {
      expect(await hangupCall(asAgent, raced, fakeMeta(async () => { throw error; }).client)).toEqual({ status: 'uncertain' });
      expect((await row(raced)).status).toBe('accepted');
    }

    // Accepted and refused: over. Gone from the member's list, no missed alert, and a late terminate fills in the end.
    expect(await hangupCall(asAgent, raced, no().client)).toEqual({ status: 'ended' });
    const after = await row(raced);
    expect(after).toMatchObject(closed);
    expect(after.ended_at).not.toBeNull();
    const list = await listActiveCalls(asAgent);
    expect(list.enabled && list.mine).toEqual([]);
    const start = Math.floor(Date.now() / 1000) - 30;
    await handleCallsChange({ accountId: A, phoneNumberId: `81${seed}`, value: callsValue(after.meta_call_id, {
      event: 'terminate', timestamp: String(start + 25), status: 'Completed', start_time: String(start), end_time: String(start + 25), duration: 25,
    }) }, async () => contactA);
    expect(await row(raced)).toMatchObject({ status: 'completed', ended_by: 'webhook', duration_seconds: 25, answered_by: agentA });
    expect(await all('SELECT id FROM notifications WHERE account_id=$1 AND dedupe_key=$2', [A, `call:${raced}:missed`])).toEqual([]);
  });

  it('(8) access: viewer, restricted role, number scope and another workspace all fail closed', async () => {
    const id = await ringing();
    const meta = fakeMeta();
    for (const member of [asViewer, asScoped, asB]) {
      expect(await codeOf(claimCall(member, id))).toBe('not_found');
      expect(await codeOf(answerCall(member, id, ANSWER, meta.client))).toBe('not_found');
      expect(await codeOf(rejectCall(member, id, meta.client))).toBe('not_found');
      expect(await codeOf(hangupCall(member, id, meta.client))).toBe('not_found');
      expect(await codeOf(releaseClaim(member, id))).toBe('not_found');
    }
    await owner.query("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'agent','calls.use')", [A]);
    expect(await codeOf(claimCall(asAgent, id))).toBe('not_found');
    expect(await listActiveCalls(asAgent)).toEqual({ enabled: false });
    await owner.query("DELETE FROM role_permission_restrictions WHERE account_id=$1 AND permission='calls.use'", [A]);
    expect(meta.fn).not.toHaveBeenCalled();
    expect((await row(id)).status).toBe('ringing');

    const bCall = await ringing({ account: B });
    const listB = await listActiveCalls(asB);
    const listA = await listActiveCalls(asOwner);
    expect(JSON.stringify(listB)).not.toContain(id);
    expect(JSON.stringify(listA)).not.toContain(bCall);
    expect(JSON.stringify(listB)).toContain(bCall);
    expect(await codeOf(claimCall(asOwner, bCall))).toBe('not_found');

    const gone = await ringing({ number: cfg.gone });
    await claimCall(asAgent, gone);
    expect(await codeOf(answerCall(asAgent, gone, ANSWER, meta.client))).toBe('disconnected');
    expect((await row(gone)).sdp_answer).toBeNull();
    expect(meta.fn).not.toHaveBeenCalled();
  });

  it('(9) ring list: assignee online rings alone; otherwise everyone; claims and dispatches hide it; mine and masking', async () => {
    const id = await ringing({ conversation: conversationA });
    const ringIds = async (member: Member) => {
      const list = await listActiveCalls(member);
      return list.enabled ? list.ringing.map((c) => c.id) : null;
    };
    // No presence: everyone rings.
    expect(await ringIds(asOwner)).toEqual([id]);
    expect(await ringIds(asAgent)).toEqual([id]);
    await owner.query("INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,'online',now())", [A, agentA]);
    expect(await ringIds(asAgent)).toEqual([id]);
    expect(await ringIds(asOwner)).toEqual([]);
    await owner.query("UPDATE member_presence SET last_seen_at=now() - interval '5 minutes' WHERE account_id=$1 AND user_id=$2", [A, agentA]);
    expect(await ringIds(asOwner)).toEqual([id]);
    await owner.query("UPDATE member_presence SET status='away', last_seen_at=now() WHERE account_id=$1 AND user_id=$2", [A, agentA]);
    expect(await ringIds(asOwner)).toEqual([id]);

    await claimCall(asAdmin, id);
    expect(await ringIds(asOwner)).toEqual([]);
    expect(await ringIds(asAdmin)).toEqual([id]);
    await owner.query("UPDATE whatsapp_calls SET updated_at=now() - interval '20 seconds' WHERE id=$1", [id]);
    expect(await ringIds(asOwner)).toEqual([id]);
    await claimCall(asAdmin, id);
    await answerCall(asAdmin, id, ANSWER, fakeMeta(async () => { throw new Error('timeout'); }).client);
    await owner.query("UPDATE whatsapp_calls SET updated_at=now() - interval '20 seconds' WHERE id=$1", [id]);
    expect(await ringIds(asOwner)).toEqual([]);
    const adminList = await listActiveCalls(asAdmin);
    expect(adminList.enabled && adminList.mine.map((c) => [c.id, c.status])).toEqual([[id, 'connecting']]);
    await owner.query("UPDATE whatsapp_calls SET status='accepted', accepted_at=now() WHERE id=$1", [id]);
    const live = await listActiveCalls(asAdmin);
    expect(live.enabled && live.mine.map((c) => [c.id, c.status])).toEqual([[id, 'live']]);

    const old = await ringing({ ageSeconds: 120 });
    expect(await ringIds(asOwner)).not.toContain(old);

    const fresh = await ringing();
    const masked = await listActiveCalls(m(maskedAgent));
    const plain = await listActiveCalls(asOwner);
    const phoneOf = (list: Awaited<ReturnType<typeof listActiveCalls>>) => (list.enabled ? list.ringing.find((c) => c.id === fresh)?.contact?.phone : null);
    expect(phoneOf(plain)).toBe(`+${customer}`);
    expect(phoneOf(masked)).not.toBe(`+${customer}`);
    expect(phoneOf(masked)).toMatch(/\d{2,4}$/);
    for (const list of [masked, plain, live]) {
      const text = JSON.stringify(list);
      expect(text).not.toMatch(/sdp|meta_call_id|wacid/);
    }

    await owner.query('UPDATE whatsapp_call_settings SET calling_enabled=false WHERE account_id=$1', [A]);
    try {
      expect(await listActiveCalls(asOwner)).toEqual({ enabled: false });
    } finally {
      await owner.query('UPDATE whatsapp_call_settings SET calling_enabled=true WHERE account_id=$1', [A]);
    }
  });

  describe('(11) ring acknowledgement (fix-j)', () => {
    const presence = (userId: string, ageSeconds: number, extra: { status?: string; manual?: boolean; account?: string } = {}) =>
      owner.query(`INSERT INTO member_presence(account_id,user_id,status,manual_away,last_seen_at)
        VALUES($1,$2,$3,$4,now() - make_interval(secs => $5))`, [extra.account ?? A, userId, extra.status ?? 'online', extra.manual ?? false, ageSeconds]);
    const seen = async () => Object.fromEntries((await all(`SELECT account_id::text || ':' || user_id::text AS key, status, manual_away, last_seen_at
      FROM member_presence WHERE account_id=ANY($1::uuid[])`, [[A, B]])).map((r) => [r.key, { status: r.status, manual: r.manual_away, at: r.last_seen_at.getTime() }]));
    const lists = async (member: Member) => {
      const list = await listActiveCalls(member);
      if (!list.enabled) throw new Error('calling is off');
      return { rings: list.ringing.map((c) => c.id), watches: list.watching.map((c) => c.id) };
    };
    const other = m(extraAgents[1]);
    const me = `${A}:${agentA}`;

    it('an assignee whose tab is gone stops being the only one after 15 seconds; their own poll makes them it again', async () => {
      await presence(agentA, 40);
      const id = await ringing({ conversation: conversationA, ageSeconds: 5 });
      expect(await lists(other)).toEqual({ rings: [], watches: [] });
      expect(await lists(asOwner)).toEqual({ rings: [], watches: [id] });
      await owner.query("UPDATE whatsapp_calls SET started_at=now() - interval '20 seconds' WHERE id=$1", [id]);
      expect(await lists(other)).toEqual({ rings: [id], watches: [] });
      expect(await lists(asOwner)).toEqual({ rings: [id], watches: [] });

      const before = (await seen())[me];
      expect((await lists(asAgent)).rings).toEqual([id]);
      const after = (await seen())[me];
      expect(after.at - before.at).toBeGreaterThan(35_000);
      expect(after.status).toBe('online');
      expect(await lists(other)).toEqual({ rings: [], watches: [] });
      expect(await lists(asOwner)).toEqual({ rings: [], watches: [id] });
      // The next poll is within 5 seconds: nothing is written.
      await lists(asAgent);
      expect((await seen())[me]).toEqual(after);
    });

    it('never brings an away member back and never creates presence: everyone keeps ringing', async () => {
      const id = await ringing({ conversation: conversationA, ageSeconds: 20 });
      expect((await lists(asAgent)).rings).toEqual([id]);
      expect(await seen()).toEqual({});
      for (const manual of [false, true]) {
        await owner.query('DELETE FROM member_presence WHERE account_id=$1', [A]);
        await presence(agentA, 40, { status: 'away', manual });
        const before = await seen();
        expect((await lists(asAgent)).rings).toEqual([id]);
        expect(await seen()).toEqual(before);
        expect((await lists(other)).rings).toEqual([id]);
      }
    });

    it('never renews an assignee outside their shift: the others keep ringing (v3.0-d)', async () => {
      // A minute-long shift twelve hours away: off shift now, at any time of day (the workspace zone is the default one).
      await owner.query(`INSERT INTO agent_shifts(account_id,user_id,weekday,start_minute,end_minute)
        SELECT $1,$2,lower(to_char(t,'Dy')),m,m+1 FROM (SELECT t,least(extract(hour FROM t)*60+extract(minute FROM t),1438)::int AS m FROM (
          SELECT (now() AT TIME ZONE coalesce((SELECT timezone FROM workspace_inbox_settings WHERE account_id=$1),'UTC')) + interval '12 hours' AS t) later) shift`, [A, agentA]);
      vi.stubEnv('WORKING_HOURS_V2_ENABLED', 'true');
      vi.stubEnv('AGENT_STATUS_V2_ENABLED', 'true');
      try {
        const id = await ringing({ conversation: conversationA, ageSeconds: 20 });
        await presence(agentA, 40);
        const before = await seen();
        await lists(asAgent);
        expect(await seen()).toEqual(before);
        expect((await lists(other)).rings).toEqual([id]);
        vi.stubEnv('AGENT_STATUS_V2_ENABLED', '');
        await lists(asAgent);
        expect((await seen())[me].at).toBeGreaterThan(before[me].at);
        expect((await lists(other)).rings).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await owner.query('DELETE FROM agent_shifts WHERE account_id=$1', [A]);
      }
    });

    it('renews only the target, only in their workspace, and nobody while calling is off', async () => {
      const id = await ringing({ conversation: conversationA, ageSeconds: 20 });
      for (const userId of [ownerA, agentA, other.userId]) await presence(userId, 40);
      await presence(ownerB, 40, { account: B });
      const before = await seen();
      expect((await lists(other)).rings).toEqual([id]);
      expect((await lists(asOwner)).rings).toEqual([id]);
      expect((await lists(asB)).rings).toEqual([]);
      expect(await seen()).toEqual(before);
      delete process.env.WHATSAPP_CALLING_ENABLED;
      expect((await activeRoute()).status).toBe(404);
      expect(await seen()).toEqual(before);
      process.env.WHATSAPP_CALLING_ENABLED = 'true';
      await lists(asAgent);
      const after = await seen();
      expect(after[me].at).toBeGreaterThan(before[me].at);
      expect({ ...after, [me]: null }).toEqual({ ...before, [me]: null });
    });

    it('a failed renewal never fails the poll, and a dry run renews nothing', async () => {
      const id = await ringing({ conversation: conversationA, ageSeconds: 20 });
      await presence(agentA, 40);
      const before = await seen();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect((await withDryRun(() => lists(asAgent))).rings).toEqual([id]);
      expect(warn).not.toHaveBeenCalled();
      expect(await seen()).toEqual(before);

      // Only this test's workspace: the trigger is dropped again below.
      await owner.query(`CREATE FUNCTION fixj_refuse_presence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test only'; END $$`);
      try {
        await owner.query(`CREATE TRIGGER fixj_refuse_presence BEFORE UPDATE ON member_presence FOR EACH ROW
          WHEN (OLD.account_id = '${A}'::uuid) EXECUTE FUNCTION fixj_refuse_presence()`);
        expect((await lists(asAgent)).rings).toEqual([id]);
        expect(warn.mock.calls).toEqual([['[calls] ring ack', { outcome: 'failed' }]]);
      } finally {
        await owner.query('DROP FUNCTION fixj_refuse_presence() CASCADE');
      }
      expect(await seen()).toEqual(before);
    });
  });

  it('(10) the app role still cannot read SDP', async () => {
    await ringing();
    await expect(withTenant({ accountId: A, userId: ownerA, role: 'owner' }, (tx) => tx.$queryRaw`SELECT sdp_offer FROM whatsapp_calls LIMIT 1`))
      .rejects.toThrow(/permission denied/);
    await expect(withTenant({ accountId: A, userId: ownerA, role: 'owner' }, (tx) => tx.$queryRaw`SELECT sdp_answer FROM whatsapp_calls LIMIT 1`))
      .rejects.toThrow(/permission denied/);
  });
});
