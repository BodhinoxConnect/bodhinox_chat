// ca3-c on PostgreSQL: a person decides whether a call the AI made went out (kind voice_dial). Real roles, the real dial and a fake LiveKit that counts
// the requests which would make a phone ring. The rules that allow a call exist only here. Every id, number and price is invented.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomRole } from '@/lib/auth/custom-roles';
import { istDay } from '@/lib/billing/reconciliation';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { deleteVoiceCall } from '@/lib/voice/delete-call';
import { setVoiceLineOutboundTrunk } from '@/lib/voice/lines';
import { runVoiceDial, runVoiceDialPlace } from '@/lib/voice/outbound-dial';
import type { OutboundRules } from '@/lib/voice/outbound-rules';
import { clearLostDials } from '@/lib/voice/outbound-settle';
import { runVoiceCallsSweep } from '@/lib/voice/sweep';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { answered, finish, postVoice, q, ready, resetVoice, setUpVoice, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { countNeedsReview, listNeedsReview, resolveNeedsReview, type NeedsReviewAction } from './review';

const STAFF = `review-dial-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const NUMBER = '919000012345';
const allow: OutboundRules = async () => null;
const newId = (start: string) => `${start}${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`;
const customRole = (access: CustomRole['access']): CustomRole => ({ id: randomUUID(), name: 'Test role', baseRole: 'admin', access, restricted: [] });

describe.skipIf(!fixtureDatabaseUrls())('a person decides whether a call by the AI went out (ca3-c)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant, contactId: string;
  let rooms: { claim: string }[] = [], dials = 0;

  const member = (t: VoiceTenant, role?: CustomRole) => ({ accountId: t.accountId, userId: t.users.owner.userId, role: role ? 'admin' as const : 'owner' as const, customRole: role });
  const decide = (id: string, action: NeedsReviewAction, who = member(a)) => resolveNeedsReview(who, id, action);
  const list = async (who = member(a)) => (await listNeedsReview(who, { kind: 'voice_dial' })).items;
  const of = async (id: string) => (await q<{ state: string; code: string | null; attempts: number; call_id: string | null; number: string | null; due: boolean; ended: boolean }>(`SELECT state, code,
    attempts::int, call_id::text, phone_number AS number, next_at <= now() AS due, ended_at IS NOT NULL AS ended FROM voice_call_requests WHERE id = $1`, [id]))[0];
  const record = async (id: string) => (await q<{ key: string; status: string }>('SELECT idempotency_key AS key, status FROM outbound_intents WHERE id = $1', [id]))[0];
  const audits = (id: string) => q<{ action: string; user_id: string; metadata: object }>('SELECT action, user_id::text, metadata FROM audit_logs WHERE resource_id = $1', [id]);
  const jobs = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE tenant_id = $1 AND type LIKE 'voice.dial%'", [a.accountId]))[0].n;

  const request = async () => (await q<{ id: string }>(`INSERT INTO voice_call_requests(account_id, contact_id, line_id, purpose, created_by)
    VALUES($1, $2, $3, 'service', $4) RETURNING id::text`, [a.accountId, contactId, a.lineId, a.users.owner.userId]))[0].id;
  const dial = (id: string, rules?: OutboundRules) => runVoiceDial(a.accountId, id, false, rules);
  /** Dialled, and LiveKit gave no clear answer. The call still runs. */
  const unclear = async (id: string) => {
    await dial(id, allow);
    const token = (await postVoice('claim', { claim: rooms.at(-1)!.claim, service_version: 'test-1' })).body.token as string;
    expect((await postVoice('turns', { turns: [], events: [ready()] }, token)).status).toBe(200);
    const callId = (await of(id)).call_id!;
    await runVoiceDialPlace(a.accountId, callId, allow);
    const [item] = await q<{ id: string }>('SELECT id::text FROM outbound_intents WHERE idempotency_key = $1', [`${a.accountId}:voice-dial:${id}:${callId}`]);
    return { callId, token, item: item.id };
  };
  const swept = async (callId: string) => {
    await q("UPDATE voice_calls SET started_at = started_at - interval '181 seconds', last_event_at = last_event_at - interval '181 seconds' WHERE id = $1", [callId]);
    expect(await runVoiceCallsSweep(a.accountId)).toBe(1);
  };
  const later = (item: string, minutes: number) => q("UPDATE outbound_intents SET created_at = created_at - make_interval(mins => $2) WHERE id = $1", [item, minutes]);
  /** Dialled, unclear, the call closed, and so long ago that nobody can be talking any more. */
  const over = async (id: string, minutes = 21) => {
    const call = await unclear(id);
    await swept(call.callId);
    await later(call.item, minutes);
    expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
    return { id, ...call };
  };
  /** One item that a person must decide. */
  const open = async (minutes?: number) => over(await request(), minutes);
  const remove = (callId: string) => deleteVoiceCall({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, callId);
  const busy = (token: string) => postVoice('finish', finish({ outcome: 'not_answered', ended_by: 'service', reason: 'busy' }), token);
  const refusal = (code: string) => ({ name: 'NeedsReviewError', code });

  beforeEach(async () => {
    for (const [name, value] of Object.entries({ VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', VOICE_LINES_ENABLED: 'true', VOICE_OUTBOUND_ENABLED: 'true',
      VOICE_DIALING_PAUSED: '', VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
      LIVEKIT_API_KEY: 'APItestkey0000', LIVEKIT_API_SECRET: 'test-only-livekit-secret-0123456789abcdefghij', VOICE_LIVEKIT_AGENT_NAME: 'bodhinox-voice',
      NEXT_PUBLIC_VOICE_LIVEKIT_URL: 'wss://bodhinox-test.livekit.cloud' })) vi.stubEnv(name, value);
    [rooms, dials] = [[], 0];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const method = url.split('/').at(-1)!;
      if (method === 'CreateRoom') rooms.push(JSON.parse((JSON.parse(String(init.body)) as { agents: { metadata: string }[] }).agents[0].metadata) as { claim: string });
      if (method !== 'CreateSIPParticipant') return Response.json({});
      dials++;
      return new Response(JSON.stringify({ code: 'unavailable' }), { status: 503 });
    });
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    const pair = await createTenantPair({ label: 'reviewdial' });
    [a, b] = [await setUpVoice(pair.a), await setUpVoice(pair.b)];
    await resetVoice([a, b]);
    await q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [a.accountId, newId('SA'), newId('CA'), STAFF, REASON]);
    await q("UPDATE voice_provider_accounts SET kyc_status = 'accepted', checked_at = now() WHERE account_id = $1", [a.accountId]);
    await q('SELECT crm_platform_voice_declaration_set($1, $2::date, $3, false, $4, $5, true)', [a.lineId, istDay(new Date()), 'REF-1', STAFF, REASON]);
    await setVoiceLineOutboundTrunk({ accountId: a.accountId }, a.lineId, `ST_${randomBytes(6).toString('hex')}`);
    await q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [600, STAFF, REASON]);
    await q('SELECT crm_platform_voice_wallet_entry($1, $2, $3, NULL, $4, $5, $6)', [a.accountId, 'credit', 1_000_000, randomUUID(), STAFF, REASON]);
    contactId = (await q<{ id: string }>("INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Asha') RETURNING id::text",
      [a.accountId, a.users.owner.userId, `+${NUMBER}`]))[0].id;
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
    await cleanupTenants([a.accountId, b.accountId]);
  });
  afterAll(async () => { await closeFixture(); await disconnectDatabases(); });

  it('lists it with its contact and its call, for its own workspace only, and not while the call runs', async () => {
    const id = await request(), { callId, item } = await unclear(id);
    expect(await list()).toEqual([]);
    for (const action of ['was_sent', 'send_again'] as const) await expect(decide(item, action)).rejects.toMatchObject(refusal('not_yet'));
    expect(await of(id)).toMatchObject({ state: 'unclear', call_id: callId, number: NUMBER });
    expect(await record(item)).toMatchObject({ status: 'unknown' });
    await swept(callId);
    await later(item, 21);
    expect(await list()).toEqual([{ id: item, kind: 'voice_dial', reason: 'dial_unclear', contact: { id: contactId, name: 'Asha' }, conversation_id: null,
      created_at: expect.any(String), can_send_again: true, call_id: callId }]);
    expect(await countNeedsReview(member(a))).toBe(1);
    expect((await listNeedsReview(member(a), { kind: 'other' })).items).toEqual([]);
    expect(await list(member(b))).toEqual([]);
    await expect(decide(item, 'send_again', member(b))).rejects.toMatchObject(refusal('not_found'));
    expect(await record(item)).toMatchObject({ status: 'unknown' });
  });

  it.each(['the call closed', 'the call deleted', 'the contact deleted', 'the contact erased'])('nothing is decided while the phone may still ring or talk, and its number stays taken: %s', async (how) => {
    // The sweep closed the call after three minutes, and nobody knows whether the talk goes on.
    const { id, item, callId } = await open(3);
    if (how === 'the call deleted') await remove(callId);
    if (how === 'the contact deleted') await q('DELETE FROM contacts WHERE id = $1', [contactId]);
    if (how === 'the contact erased') await runContactErasure(a.accountId, { contactId, requestedBy: a.users.owner.userId }, randomUUID());
    if (how.startsWith('the contact')) contactId = (await q<{ id: string }>("INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Asha') RETURNING id::text",
      [a.accountId, a.users.owner.userId, `+${NUMBER}`]))[0].id;
    const before = await of(id), other = await request(), due = (wish: string) => q("UPDATE voice_call_requests SET next_at = now() - interval '1 second' WHERE id = $1", [wish]);
    for (const minutes of [0, 16]) {
      await later(item, minutes);
      expect(await list()).toEqual([]);
      expect(await countNeedsReview(member(a))).toBe(0);
      for (const action of ['was_sent', 'send_again'] as const) await expect(decide(item, action)).rejects.toMatchObject(refusal('not_yet'));
      expect(await of(id)).toEqual(before);
      await due(other);
      await dial(other, allow);
      expect(await of(other)).toMatchObject({ state: 'waiting', code: 'contact_busy' });
    }
    expect([await record(item), await audits(item), dials]).toMatchObject([{ status: 'unknown' }, [], 1]);
    await later(item, 2);
    expect(await list()).toMatchObject([{ id: item, can_send_again: how === 'the call closed' }]);
    await decide(item, 'was_sent');
    await due(other);
    await over(other);
    expect(dials).toBe(2);
  });

  it('proof settles it also while the phone may still ring', async () => {
    const { id, item, callId } = await open(3);
    await q("UPDATE voice_calls SET end_reason = 'busy' WHERE id = $1", [callId]);
    await expect(decide(item, 'was_sent')).rejects.toMatchObject(refusal('not_open'));
    expect(await of(id)).toMatchObject({ state: 'waiting', code: 'busy', number: null });
  });

  it.each(['was_sent', 'send_again'] as const)('no call is promised for a request whose time is over: %s', async (action) => {
    const { id, item } = await open();
    await q("UPDATE voice_call_requests SET expires_at = now() - interval '1 minute' WHERE id = $1", [id]);
    expect(await list()).toMatchObject([{ id: item, can_send_again: false }]);
    expect(await decide(item, action)).toMatchObject({ requeued: false });
    expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'expired', number: null, ended: true });
  });

  it('"Call again" phones nobody, keeps the key, and the request passes the whole gate again', async () => {
    const { id, callId, item } = await open(), before = await record(item), queued = await jobs();
    expect(await decide(item, 'send_again')).toEqual({ id: item, action: 'send_again', requeued: true });
    expect(await record(item)).toEqual({ key: before.key, status: 'failed' });
    expect(await of(id)).toMatchObject({ state: 'waiting', code: null, attempts: 1, number: null, due: true, ended: false });
    expect([dials, await jobs()]).toEqual([1, queued]);
    const written = await audits(item);
    expect(written).toEqual([{ action: 'needs_review.send_again', user_id: a.users.owner.userId, metadata: { kind: 'voice_dial', status: 'unknown', requeued: true } }]);
    expect(JSON.stringify(written)).not.toContain(NUMBER.slice(2));
    // The job of the old call, run once more, dials nothing.
    await runVoiceDialPlace(a.accountId, callId, allow);
    expect(dials).toBe(1);
    // The next dial is a new call with a key of its own.
    const next = await over(id);
    expect(next.callId).not.toBe(callId);
    expect(next.item).not.toBe(item);
    expect([dials, (await of(id)).attempts]).toEqual([2, 2]);
    // And with the real rules, which allow nothing, there is none.
    await decide(next.item, 'send_again');
    await dial(id);
    expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'rules_missing' });
    expect(dials).toBe(2);
  });

  it('stops at four dials', async () => {
    let last = await open();
    const { id } = last;
    for (let n = 2; n <= 4; n++) {
      expect(await list()).toMatchObject([{ id: last.item, can_send_again: true }]);
      expect(await decide(last.item, 'send_again')).toMatchObject({ requeued: true });
      last = await over(id);
      expect(await of(id)).toMatchObject({ state: 'unclear', attempts: n });
    }
    expect(await list()).toMatchObject([{ id: last.item, can_send_again: false }]);
    expect(await decide(last.item, 'send_again')).toMatchObject({ requeued: false });
    expect(await of(id)).toMatchObject({ state: 'done', code: 'not_reached', attempts: 4, number: null, ended: true });
    expect(dials).toBe(4);
  });

  it('a call that is deleted after "Call again" ends it: nothing shows any more whether somebody answered', async () => {
    const { id, item, callId } = await open();
    await decide(item, 'send_again');
    await remove(callId);
    await dial(id, allow);
    expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'call_gone', ended: true });
    expect(dials).toBe(1);
  });

  it.each(['was_sent', 'send_again'] as const)('after the retention took the events of the call nobody is phoned again: %s', async (action) => {
    const { id, item, callId } = await open();
    await q("UPDATE voice_call_requests SET expires_at = now() + interval '30 days' WHERE id = $1", [id]);
    await q("UPDATE voice_calls SET started_at = started_at - interval '8 days', ended_at = ended_at - interval '8 days', last_event_at = last_event_at - interval '8 days' WHERE id = $1", [callId]);
    await q('DELETE FROM voice_call_events WHERE call_id = $1', [callId]);
    // Nothing shows any more whether somebody answered.
    expect(await list()).toMatchObject([{ id: item, can_send_again: false }]);
    expect(await decide(item, action)).toMatchObject({ requeued: false });
    await dial(id, allow);
    expect(await of(id)).toMatchObject({ state: 'cancelled', code: 'call_gone', attempts: 1 });
    expect(dials).toBe(1);
  });

  it('"It went out" ends the request for good', async () => {
    const { id, item } = await open();
    expect(await decide(item, 'was_sent')).toEqual({ id: item, action: 'was_sent', requeued: false });
    expect(await of(id)).toMatchObject({ state: 'done', code: 'marked_called', number: null, ended: true });
    expect(await record(item)).toMatchObject({ status: 'accepted' });
    expect(await audits(item)).toMatchObject([{ action: 'needs_review.was_sent', metadata: { requeued: false } }]);
    await dial(id, allow);
    expect(dials).toBe(1);
    await expect(decide(item, 'send_again')).rejects.toMatchObject(refusal('not_open'));
    expect(await list()).toEqual([]);
  });

  it.each([['send_again', 'send_again'], ['send_again', 'was_sent'], ['was_sent', 'was_sent']] as const)('two clicks at once decide once: %s and %s', async (one, two) => {
    const { id, item } = await open();
    const results = await Promise.allSettled([decide(item, one), decide(item, two)]);
    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: refusal('not_open') });
    expect(await of(id)).toMatchObject(won[0].value.requeued ? { state: 'waiting', ended: false } : { state: 'done', code: 'marked_called' });
    expect(await audits(item)).toHaveLength(1);
  });

  it('a person and the end of the call at the same time: one of them wins', async () => {
    for (const action of ['was_sent', 'send_again', 'was_sent', 'send_again'] as const) {
      const { id, item, token } = await open();
      const [decision, end] = await Promise.allSettled([decide(item, action), busy(token)]);
      expect(end).toMatchObject({ value: { status: 200 } });
      const after = await of(id);
      if (decision.status === 'rejected') {
        expect(decision.reason).toMatchObject(refusal('not_open'));
        expect(after).toMatchObject({ state: 'waiting', code: 'busy', due: false });
      } else expect(after).toMatchObject(action === 'was_sent' ? { state: 'done', code: 'marked_called' } : { state: 'waiting', code: null, due: true });
      expect(await audits(item)).toHaveLength(decision.status === 'fulfilled' ? 1 : 0);
      await q('DELETE FROM voice_call_requests WHERE id = $1', [id]);
      await q("UPDATE voice_call_tokens SET slot_until = now() - interval '1 second' WHERE account_id = $1 AND slot_until IS NOT NULL", [a.accountId]);
    }
  });

  it('never repeats a call that was answered, whether the word comes before or after the decision', async () => {
    const early = await open();
    // The phone company says that it was answered, and nothing has settled the request with that yet.
    await q(`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at) VALUES($1, $2, 'provider:test', 'ended', 'provider', false, now())`,
      [a.accountId, early.callId]);
    await expect(decide(early.item, 'send_again')).rejects.toMatchObject(refusal('not_open'));
    // The proof is kept although the click was refused.
    expect(await of(early.id)).toMatchObject({ state: 'done', code: 'talked', number: null });
    expect(await record(early.item)).toMatchObject({ status: 'accepted' });
    // A call that runs again after all, because its word came after the sweep, cannot be decided.
    const back = await open();
    expect((await postVoice('turns', { turns: [], events: [answered()] }, back.token)).status).toBe(200);
    expect(await list()).toEqual([]);
    await expect(decide(back.item, 'send_again')).rejects.toMatchObject(refusal('not_yet'));
    expect((await postVoice('finish', finish({ outcome: 'ended', ended_by: 'caller', reason: 'caller_hung_up', answered_at_ms: Date.now() - 20_000, duration_seconds: 20 }), back.token)).status).toBe(200);
    expect(await of(back.id)).toMatchObject({ state: 'done', code: 'talked' });
    const late = await open();
    await decide(late.item, 'send_again');
    expect((await postVoice('turns', { turns: [], events: [answered()] }, late.token)).status).toBe(200);
    await dial(late.id, allow);
    expect(await of(late.id)).toMatchObject({ state: 'done', code: 'talked' });
    expect(dials).toBe(3);
  });

  it.each(['was_sent', 'send_again'] as const)('works when the call was deleted, and then calls nobody: %s', async (action) => {
    const { id, item, callId } = await open();
    await remove(callId);
    const [row] = await list();
    expect(row).toMatchObject({ id: item, contact: null, can_send_again: false });
    expect(row).not.toHaveProperty('call_id');
    expect(await decide(item, action)).toMatchObject({ requeued: false });
    expect(await of(id)).toMatchObject({ state: 'done', code: 'no_word', number: null, ended: true });
    expect(await list()).toEqual([]);
  });

  it.each(['was_sent', 'send_again'] as const)('works when the contact was deleted, and the request with it: %s', async (action) => {
    const { id, item, callId } = await open();
    await q('DELETE FROM contacts WHERE id = $1', [contactId]);
    expect(await of(id)).toBeUndefined();
    expect(await list()).toMatchObject([{ id: item, contact: null, can_send_again: false, call_id: callId }]);
    expect(await decide(item, action)).toMatchObject({ requeued: false });
    expect(await record(item)).toMatchObject({ status: action === 'was_sent' ? 'accepted' : 'failed' });
    expect(await audits(item)).toHaveLength(1);
  });

  it('works when an erasure took the call, the contact and the request', async () => {
    const { item, callId } = await open(), before = await record(item);
    await q('DELETE FROM voice_call_requests WHERE call_id = $1', [callId]);
    await q('DELETE FROM voice_calls WHERE id = $1', [callId]);
    await q('DELETE FROM contacts WHERE id = $1', [contactId]);
    expect(await list()).toMatchObject([{ id: item, contact: null, can_send_again: false }]);
    expect(await decide(item, 'send_again')).toMatchObject({ requeued: false });
    expect(await record(item)).toEqual({ key: before.key, status: 'failed' });
  });

  it('two people at once when only the send record is left: the second is told that it is closed', async () => {
    const { item, callId } = await open();
    await q('DELETE FROM voice_call_requests WHERE call_id = $1', [callId]);
    await q('DELETE FROM voice_calls WHERE id = $1', [callId]);
    // The first click, not committed yet.
    const first = await fixtureOwnerPool().connect();
    try {
      await first.query('BEGIN');
      await first.query("UPDATE outbound_intents SET status = 'failed' WHERE id = $1", [item]);
      const second = decide(item, 'send_again').then(() => 'decided', (error: { code?: string }) => error.code);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await first.query('COMMIT');
      expect(await second).toBe('not_open');
    } finally { first.release(); }
  });

  it('an item of an earlier call does not touch the call that runs now', async () => {
    const { id, item } = await open();
    await decide(item, 'send_again');
    const next = await unclear(id);
    // dispatchOnce of a worker that was stuck writes its result late.
    await q("UPDATE outbound_intents SET status = 'unknown' WHERE id = $1", [item]);
    expect(await decide(item, 'was_sent')).toMatchObject({ requeued: false });
    expect(await of(id)).toMatchObject({ state: 'unclear', call_id: next.callId, number: NUMBER });
  });

  it('a call whose end was not settled is settled first', async () => {
    const { id, item, callId } = await open();
    // A settling that fails each time: one more failed start than the table allows.
    await q('UPDATE voice_call_requests SET start_failures = 20 WHERE id = $1', [id]);
    await q("UPDATE voice_calls SET end_reason = 'dial_failed' WHERE id = $1", [callId]);
    await q("UPDATE voice_call_requests SET state = 'done', phone_number = NULL, ended_at = now() WHERE id = $1", [id]);
    const other = (await q<{ id: string }>(`INSERT INTO voice_call_requests(account_id, contact_id, line_id, purpose, state, call_id, phone_number, start_failures)
      VALUES($1, $2, $3, 'service', 'calling', $4, $5, 20) RETURNING id::text`, [a.accountId, contactId, a.lineId, callId, NUMBER]))[0].id;
    await q('UPDATE outbound_intents SET idempotency_key = $2 WHERE id = $1', [item, `${a.accountId}:voice-dial:${other}:${callId}`]);
    await expect(decide(item, 'send_again')).rejects.toMatchObject(refusal('not_yet'));
    expect(await of(other)).toMatchObject({ state: 'calling', number: NUMBER });
    expect(await record(item)).toMatchObject({ status: 'unknown' });
  });

  it('a member without the calls or the contacts area sees nothing and can do nothing', async () => {
    const { id, item } = await open(), before = await record(item);
    const full = { chats: 'admin', calls: 'admin', contacts: 'admin' } as const;
    for (const access of [{ ...full, calls: 'none' }, { ...full, calls: 'viewer' }, { ...full, contacts: 'none' }] as CustomRole['access'][]) {
      const who = member(a, customRole(access));
      expect(await list(who)).toEqual([]);
      expect(await countNeedsReview(who)).toBe(0);
      for (const action of ['was_sent', 'send_again'] as const) await expect(decide(item, action, who)).rejects.toMatchObject(refusal('not_found'));
    }
    expect(await record(item)).toEqual(before);
    expect(await of(id)).toMatchObject({ state: 'unclear', number: NUMBER });
    expect(await audits(item)).toEqual([]);
    expect(await list(member(a, customRole(full)))).toHaveLength(1);
    await decide(item, 'was_sent');
    await expect(decide(item, 'was_sent', member(a, customRole({ ...full, calls: 'none' })))).rejects.toMatchObject(refusal('not_found'));
  });

  it('the hourly clean-up leaves an item to the person', async () => {
    const { id, item, callId } = await open();
    await q("UPDATE voice_calls SET started_at = started_at - interval '4 hours', ended_at = ended_at - interval '4 hours', last_event_at = last_event_at - interval '4 hours' WHERE id = $1", [callId]);
    await clearLostDials(a.accountId);
    expect(await of(id)).toMatchObject({ state: 'unclear' });
    expect(await decide(item, 'send_again')).toMatchObject({ requeued: true });
  });
});
