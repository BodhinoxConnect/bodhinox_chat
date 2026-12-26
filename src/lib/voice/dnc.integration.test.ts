// ca3-d1: a caller who asks in a call for no more calls is on the workspace's do-not-call list, once, and the call never suffers from it. On
// PostgreSQL through the real routes and the worker role. Who may read and change the list: voice-rules-tables. The numbers are invented.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { answered, claimedCall, finish, grantCall, postVoice, privateIn, q, resetVoice, setUpVoice, turn, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { dncNumber, typedDncNumber } from './dnc';
import { sweepVoiceData } from './retention';

const NUMBER = '919000012345', OTHER = '919811100022';
const wish = (code: 'voice' | 'key' = 'voice', change: object = {}) => ({ key: 'opt_out:1', kind: 'opt_out', code, value_ms: null, at_ms: Date.now(), ...change });
const said = (seq = 0, content = 'Please stop calling me.', change: object = {}) => turn(seq, content, change);
const entries = (t: VoiceTenant) => q<{ phone_number: string; source: string; call_id: string | null; removed: boolean }>(
  'SELECT phone_number, source, call_id::text, removed_at IS NOT NULL AS removed FROM voice_dnc_entries WHERE account_id = $1 ORDER BY created_at, id', [t.accountId]);
const audits = (t: VoiceTenant) => q<{ resource_id: string; user_id: string | null; metadata: object }>(
  "SELECT resource_id, user_id, metadata FROM audit_logs WHERE account_id = $1 AND action = 'voice.dnc.added'", [t.accountId]);
const adminRemoves = (t: VoiceTenant) => q('UPDATE voice_dnc_entries SET removed_at = now(), removed_by = $2 WHERE account_id = $1 AND removed_at IS NULL', [t.accountId, t.users.owner.userId]);
const turnsOf = async (callId: string) => (await q('SELECT seq FROM voice_call_turns WHERE call_id = $1', [callId])).length;
const waitsForRow = () => vi.waitFor(async () => {
  expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).not.toEqual([]);
}, { timeout: 4_000, interval: 20 });

it('one form for one number, and none for what cannot be phoned back', () => {
  expect(['919000012345', '9109000012345', '00919000012345', '4930123456'].map(dncNumber)).toEqual([NUMBER, NUMBER, NUMBER, '4930123456']);
  expect([null, '', '12345', '139', '123456', '09000012345', '0', '1234567890123456', '+919000012345', 'x'].map(dncNumber).filter(Boolean)).toEqual([]);
});

it('a typed number has its country code; a digit too many or too few is refused unless the caller asks otherwise', () => {
  expect(['+91 90000-12345', '0091 9000012345', '+91 (0) 90000 12345', '\u202a+91\u00a090000\u201112345\u202c', '+91\u200b 90000\u201312345', '+65 9123 4567', '+49 30 123456'].map((typed) => typedDncNumber(typed))).toEqual([NUMBER, NUMBER, NUMBER, NUMBER, NUMBER, '6591234567', '4930123456']);
  expect(['90000 12345', NUMBER, '09000012345', '+', '+12345', '+44 (0)20 7946 0958', '+44 ( 0 ) 20 7946 0958', '+44 (\u200b0) 20 7946 0958', '+91 90000 1234', '+91 90000 123456', 'x'].map((typed) => typedDncNumber(typed)).filter(Boolean)).toEqual([]);
  expect(['+91 90000 1234', '90000 12345', '+44 (0)20 7946 0958'].map((typed) => typedDncNumber(typed, false))).toEqual(['91900001234', null, null]);
});

describe.skipIf(!fixtureDatabaseUrls())('a wish for no more calls, in a call (ca3-d1)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  const lines: string[] = [];
  const post = (token: string, turns: object[], events: object[] = []) => postVoice('turns', { turns, events }, token);
  const call = (t = a, caller: string | null = `+${NUMBER}`) => grantCall(t, { caller_number: caller });
  const session = async (token: string) => (await postVoice('session', {}, token)).body;
  const contact = async (phone: string, t = a, email: string | null = null) => (await q<{ id: string }>(
    "INSERT INTO contacts(account_id, user_id, phone, email, name) VALUES($1, $2, $3, $4, 'Caller') RETURNING id::text", [t.accountId, t.users.owner.userId, phone, email]))[0].id;
  const fillEvents = (callId: string) => q(`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at)
    SELECT $1, $2, 'fill:' || i, 'ai_retry', 'service', false, now() FROM generate_series(1, 500) i`, [a.accountId, callId]);

  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voicednc' });
    a = await setUpVoice(pair.a);
    b = await setUpVoice(pair.b);
  }, 120_000);
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_LINES_ENABLED: 'true',
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    lines.length = 0;
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(JSON.stringify(args)); });
    await resetVoice([a, b]);
    for (const table of ['voice_dnc_entries', 'contacts', 'audit_logs']) await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[a.accountId, b.accountId]]);
  });
  afterEach(() => {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    expect(privateIn(lines.join('\n'))).toEqual([]);
    for (const number of [NUMBER, OTHER, '9000012345']) expect(lines.join('\n')).not.toContain(number);
  });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it.each(['voice', 'key'] as const)('the event "%s" makes one entry and one audit row without the number, also on a call nobody has confirmed', async (code) => {
    const { token, callId } = await call();
    expect(await post(token, [], [wish(code)])).toMatchObject({ status: 200, body: { stored: 1, duplicates: 0 } });
    expect(await entries(a)).toEqual([{ phone_number: NUMBER, source: code, call_id: callId, removed: false }]);
    const [audit, ...more] = await audits(a);
    expect([audit.user_id, audit.metadata, more]).toEqual([null, { source: code, call_id: callId }, []]);
    expect(JSON.stringify(audit)).not.toContain('9000012345');
    expect(await q("SELECT kind, code, applied FROM voice_call_events WHERE call_id = $1 AND event_key = 'svc:1:opt_out:1'", [callId])).toEqual([{ kind: 'opt_out', code, applied: false }]);
    expect(lines.filter((line) => line.includes('opt_out_listed'))).toEqual([JSON.stringify(['[voice]', { route: 'turns', code: 'opt_out_listed' }])]);
  });

  it('clear words of the caller make one too; the agent\'s words and "not now" do not', async () => {
    const { token, callId } = await call();
    await post(token, [said(0, "Don't call me now, call me tomorrow."), said(1, 'Stop calling me.', { speaker: 'agent' }), said(2, 'My wife told him stop calling me')]);
    expect(await entries(a)).toEqual([]);
    expect((await post(token, [said(3, 'Stop calling me.', { speaker: 'agent' }), said(4, 'मुझे दोबारा कॉल मत करना')])).body).toEqual({ stored: 2, duplicates: 0 });
    expect(await entries(a)).toEqual([{ phone_number: NUMBER, source: 'voice', call_id: callId, removed: false }]);
  });

  it('event and words, together, repeated and at the same time: one entry', async () => {
    const { token } = await call();
    const all = await Promise.all([post(token, [said()], [wish('key')]), post(token, [said()], [wish('key')]), post(token, [said(2)]), post(token, [], [wish('key', { key: 'opt_out:2' })])]);
    expect(all.map((reply) => reply.status)).toEqual([200, 200, 200, 200]);
    await post(token, [said()], [wish('key')]);
    expect(await entries(a)).toHaveLength(1);
    expect(await audits(a)).toHaveLength(1);
  });

  it('two calls of one number at once: one entry, in each workspace its own', async () => {
    const calls = [await call(), await call(), await call(b)];
    expect((await Promise.all(calls.map(({ token }) => post(token, [said()], [wish()])))).map((reply) => reply.status)).toEqual([200, 200, 200]);
    expect([(await entries(a)).length, (await entries(b)).length]).toEqual([1, 1]);
    expect((await entries(b))[0].call_id).toBe(calls[2].callId);
  });

  it('while an admin adds the same number the post waits for that, and keeps its turns', async () => {
    const { token, callId } = await call(), admin = await fixtureOwnerPool().connect();
    try {
      await admin.query('BEGIN');
      await admin.query("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'staff')", [a.accountId, NUMBER]);
      const reply = post(token, [said()], [wish()]);
      await waitsForRow();
      await admin.query('COMMIT');
      expect((await reply).body).toEqual({ stored: 2, duplicates: 0 });
    } finally {
      await admin.query('ROLLBACK');
      admin.release();
    }
    expect([(await entries(a)).map((row) => row.source), await turnsOf(callId), await audits(a)]).toEqual([['staff'], 1, []]);
  });

  it('a late repeat never brings back what an admin removed, whoever had made the entry', async () => {
    const first = await call();
    const body = [[said()], [wish()]] as const;
    await post(first.token, [...body[0]], [...body[1]]);
    await adminRemoves(a);
    await post(first.token, [...body[0]], [...body[1]]);
    expect((await entries(a)).map((row) => row.removed)).toEqual([true]);
    // Here the number was on the list already, so this call made no entry.
    await q("INSERT INTO voice_dnc_entries(account_id, phone_number, source) VALUES($1, $2, 'staff')", [a.accountId, NUMBER]);
    const second = await call();
    await post(second.token, [...body[0]], [...body[1]]);
    await adminRemoves(a);
    await post(second.token, [...body[0]], [...body[1]]);
    expect((await entries(a)).map((row) => row.removed)).toEqual([true, true]);
    // A new call with the wish counts again.
    await post((await call()).token, [], [wish()]);
    expect((await entries(a)).map((row) => row.removed)).toEqual([true, true, false]);
  });

  it('a new wish after a removal in the same call counts again, as words and as an event', async () => {
    const { token } = await call();
    await post(token, [said()], [wish()]);
    await adminRemoves(a);
    await post(token, [said(2)]);
    await adminRemoves(a);
    await post(token, [said()], [wish(), wish('key', { key: 'opt_out:2' })]);
    expect((await entries(a)).map((row) => [row.source, row.removed])).toEqual([['voice', true], ['voice', true], ['key', false]]);
  });

  it('counts after 500 events, alone and beside turns, and the event itself is not stored', async () => {
    const alone = await call(), beside = await call(a, `+${OTHER}`);
    for (const { callId } of [alone, beside]) await fillEvents(callId);
    for (let i = 0; i < 2; i++) expect(await post(alone.token, [], [wish('key')])).toMatchObject({ status: 200, body: { stored: 0, duplicates: 1 } });
    expect((await post(beside.token, [turn(0)], [wish()])).body).toEqual({ stored: 1, duplicates: 1 });
    expect((await entries(a)).map((row) => [row.phone_number, row.source])).toEqual([[NUMBER, 'key'], [OTHER, 'voice']]);
    expect(await q("SELECT 1 FROM voice_call_events WHERE account_id = $1 AND kind = 'opt_out'", [a.accountId])).toEqual([]);
    // Nothing tells such an event from its repeat, so after a removal only new words count.
    await adminRemoves(a);
    await post(alone.token, [], [wish('key')]);
    expect((await entries(a)).map((row) => row.removed)).toEqual([true, true]);
    await post(alone.token, [said(4)], [wish('key')]);
    expect((await entries(a)).filter((row) => !row.removed).map((row) => row.phone_number)).toEqual([NUMBER]);
    expect(await post(alone.token, [], [answered()])).toMatchObject({ status: 409, body: { error: 'call_limit' } });
  });

  it('counts after the end of the call, as long as turns are taken', async () => {
    const early = await call(), late = await call(a, `+${OTHER}`);
    for (const { token } of [early, late]) expect((await postVoice('finish', finish({ outcome: 'not_answered', reason: 'not_answered' }), token)).status).toBe(200);
    await q("UPDATE voice_call_tokens SET finished_at = now() - interval '290 seconds' WHERE call_id = $1", [early.callId]);
    await q("UPDATE voice_call_tokens SET finished_at = now() - interval '301 seconds' WHERE call_id = $1", [late.callId]);
    expect((await post(early.token, [], [wish()])).status).toBe(200);
    expect(await post(late.token, [], [wish()])).toMatchObject({ status: 401, body: { error: 'token_expired' } });
    expect((await entries(a)).map((row) => row.phone_number)).toEqual([NUMBER]);
  });

  it.each([['hidden', null], ['short', '+12345'], ['a leading zero', '0012345'], ['six digits', '123456']])('a number that cannot be listed (%s): "hidden", and the whole post is stored', async (_name, caller) => {
    const { token, callId } = await call(a, caller);
    expect((await session(token)).opt_out).toBe('hidden');
    expect(await post(token, [said(), turn(1)], [answered(), wish()])).toMatchObject({ status: 200, body: { stored: 4, duplicates: 0 } });
    expect([await entries(a), await turnsOf(callId)]).toEqual([[], 2]);
  });

  it('a known caller: the contact\'s number in the one form, also after a change, and none when it is no phone number any more', async () => {
    const person = await contact(`+910${NUMBER.slice(2)}`), changed = await call(), broken = await call();
    expect((await session(changed.token)).opt_out).toBe('number');
    expect(await q('SELECT contact_id::text, remote_phone FROM voice_calls WHERE id = $1', [changed.callId])).toEqual([{ contact_id: person, remote_phone: null }]);
    await post(changed.token, [], [wish()]);
    expect((await entries(a)).map((row) => row.phone_number)).toEqual([NUMBER]);
    await q("UPDATE contacts SET phone = '12345' WHERE id = $1", [person]);
    expect((await session(broken.token)).opt_out).toBe('hidden');
    expect((await post(broken.token, [said()], [wish()])).body).toEqual({ stored: 2, duplicates: 0 });
    expect(await entries(a)).toHaveLength(1);
    await q('UPDATE contacts SET phone = $2 WHERE id = $1', [person, `+${OTHER}`]);
    await post(broken.token, [], [wish('voice', { key: 'opt_out:2' })]);
    expect((await entries(a)).map((row) => row.phone_number)).toEqual([NUMBER, OTHER]);
  });

  it('the contact lost its number after session had said "number": one line in the log says so, once, and never for a hidden number', async () => {
    const person = await contact(`+${NUMBER}`, a, 'known@example.invalid'), known = await call(), hidden = await call(a, null);
    expect([(await session(known.token)).opt_out, (await session(hidden.token)).opt_out]).toEqual(['number', 'hidden']);
    await q("UPDATE contacts SET phone = '' WHERE id = $1", [person]);
    for (const { token } of [known, known, hidden]) expect((await post(token, [], [wish()])).status).toBe(200);
    expect(await entries(a)).toEqual([]);
    const noted = lines.filter((line) => line.includes('opt_out_no_number'));
    expect(noted.map((line) => JSON.parse(line)[1])).toEqual([{ route: 'turns', code: 'opt_out_no_number', account: expect.any(String) }]);
  });

  it('a contact deleted or merged away during the call: the number is listed all the same, and a merge changes no entry', async () => {
    const gone = await contact(`+${NUMBER}`), first = await call();
    await withTenant({ ...a.users.agent.context, userId: a.users.agent.userId }, (tx) => tx.$executeRaw`DELETE FROM contacts WHERE id = ${gone}::uuid`, getPrisma());
    expect((await post(first.token, [], [wish()])).status).toBe(200);
    const twin = await contact(`+${OTHER}`), kept = await contact('', a, 'twin@example.invalid'), second = await call(a, `+${OTHER}`);
    const merge = (into: string, from: string) => withTenant({ ...a.users.owner.context, userId: a.users.owner.userId }, (tx) => tx.$queryRaw`SELECT crm_merge_contacts(${into}::uuid, ${from}::uuid, true)`, getPrisma());
    await merge(kept, twin);
    expect((await post(second.token, [], [wish()])).status).toBe(200);
    const made = [{ phone_number: NUMBER, source: 'voice', call_id: first.callId, removed: false }, { phone_number: OTHER, source: 'voice', call_id: second.callId, removed: false }];
    expect(await entries(a)).toEqual(made);
    await merge(await contact('', a, 'other@example.invalid'), kept);
    expect(await entries(a)).toEqual(made);
  });

  it('a contact erased during the call: the service is told so, and nothing is made', async () => {
    const person = await contact(`+${NUMBER}`), { token } = await call();
    expect(await runContactErasure(a.accountId, { contactId: person }, randomUUID())).toMatchObject({ voiceCalls: 1 });
    expect(await post(token, [said()], [wish()])).toMatchObject({ status: 401, body: { error: 'token_invalid' } });
    expect(await entries(a)).toEqual([]);
  });

  it('beside an erasure and the hourly clean-up nothing gets stuck, and no post fails', async () => {
    for (let round = 0; round < 8; round++) {
      const person = await contact(`+${NUMBER}`), known = await call(), old = await call(a, `+${OTHER}`);
      await q("UPDATE voice_calls SET created_at = now() - interval '400 days', started_at = now() - interval '400 days' WHERE id = $1", [old.callId]);
      const [erased, , ...replies] = await Promise.all([runContactErasure(a.accountId, { contactId: person }, randomUUID()), sweepVoiceData(a.accountId),
        post(known.token, [said()], [wish()]), post(known.token, [said(2)]), post(old.token, [said()], [wish()]), post(old.token, [said(2)], [wish()])]);
      expect(erased).toMatchObject({ voiceCalls: 1 });
      // Before the erasure or after it, never in between.
      for (const reply of replies.slice(0, 2)) expect([200, 401]).toContain(reply.status);
      expect(replies.slice(2).map((reply) => reply.status)).toEqual([200, 200]);
      await q('DELETE FROM voice_calls WHERE account_id = $1', [a.accountId]);
    }
    expect((await entries(a)).filter((row) => row.call_id !== null)).toEqual([]);
  });

  it('a browser test hears the sentence and stores no entry', async () => {
    const { claim, callId } = await claimedCall(a);
    const { body: { token } } = await postVoice('claim', { claim, service_version: '1' });
    expect((await session(token)).opt_out).toBe('number');
    await q('UPDATE voice_calls SET remote_phone = $2 WHERE id = $1', [callId, NUMBER]);
    expect((await post(token, [said()], [wish()])).body).toEqual({ stored: 2, duplicates: 0 });
    expect(await entries(a)).toEqual([]);
  });

  describe('the switch', () => {
    const offered = (callId: string) => q("SELECT 1 FROM voice_call_events WHERE call_id = $1 AND kind = 'opt_out_offered'", [callId]);

    it('off from the start: no field, no note, no entry, and the limit of events as before', async () => {
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      const { token, callId } = await call();
      expect(await session(token)).not.toHaveProperty('opt_out');
      expect((await post(token, [said()], [wish()])).body).toEqual({ stored: 2, duplicates: 0 });
      expect([await offered(callId), await entries(a)]).toEqual([[], []]);
      await fillEvents(callId);
      expect(await post(token, [], [wish('voice', { key: 'opt_out:2' })])).toMatchObject({ status: 409, body: { error: 'call_limit' } });
    });

    it('turned off during the call: what session offered is kept, for the event only, also after 500 events', async () => {
      const kept = await call(), never = await call(a, `+${OTHER}`);
      for (let i = 0; i < 2; i++) expect((await session(kept.token)).opt_out).toBe('number');
      expect(await offered(kept.callId)).toHaveLength(1);
      await fillEvents(kept.callId);
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      await post(kept.token, [said()]);
      expect(await entries(a)).toEqual([]);
      expect((await post(kept.token, [], [wish()])).status).toBe(200);
      // This one never asked for its session.
      await post(never.token, [said()], [wish()]);
      expect((await entries(a)).map((row) => row.phone_number)).toEqual([NUMBER]);
    });
  });
});
