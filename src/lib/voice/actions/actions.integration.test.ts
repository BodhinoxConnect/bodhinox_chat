// ca2-b on PostgreSQL, through the signed route and the real roles; only Meta is replaced. Once per step, the call's own contact
// and workspace, the agent's list, the limits, WhatsApp's rules, and that the rows go with the call.
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ sendText: vi.fn() }));
/** What happens at one exact moment: before the tag is written, before the booking is made, between the two checks of a send, or before staff are alerted. */
const moment = vi.hoisted(() => ({ tag: null as null | (() => unknown), booking: null as null | (() => unknown), send: null as null | (() => unknown), alert: null as null | (() => unknown) }));
vi.mock('@/lib/notifications/emit', async (original) => {
  const real = await original<typeof import('@/lib/notifications/emit')>();
  return { ...real, notifyHandoffUnassigned: async (...args: Parameters<typeof real.notifyHandoffUnassigned>) => { await moment.alert?.(); return real.notifyHandoffUnassigned(...args); } };
});
vi.mock('@/lib/contacts/tag-write', async (original) => {
  const real = await original<typeof import('@/lib/contacts/tag-write')>();
  return { ...real, addContactTagIfAbsent: async (...args: Parameters<typeof real.addContactTagIfAbsent>) => { await moment.tag?.(); return real.addContactTagIfAbsent(...args); } };
});
vi.mock('@/lib/appointments/booking', async (original) => {
  const real = await original<typeof import('@/lib/appointments/booking')>();
  return { ...real, bookAppointment: async (...args: Parameters<typeof real.bookAppointment>) => { await moment.booking?.(); return real.bookAppointment(...args); } };
});
vi.mock('@/lib/whatsapp/bot-pause', async (original) => {
  const real = await original<typeof import('@/lib/whatsapp/bot-pause')>();
  return { ...real, automatedSendStopReason: async (...args: Parameters<typeof real.automatedSendStopReason>) => {
    const reason = await real.automatedSendStopReason(...args);
    await moment.send?.();
    return reason;
  } };
});
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...await original<typeof import('@/lib/whatsapp/meta-api')>(), sendTextMessage: (...args: unknown[]) => meta.sendText(...args),
}));

import { GET as settingsRead, PUT as settingsSave } from '@/app/api/voice/agents/[id]/actions/route';
import { setHours, setOfferings } from '@/lib/appointments/config';
import { standingRole, type CustomRole } from '@/lib/auth/custom-roles';
import { setRouteHeader } from '@/lib/auth/route-header';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, FIXTURE_ORIGIN, signedRequest, type FixtureRole } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { answered, claimedCall, finish, grantCall, postVoice, privateIn, q, resetVoice, sendVoice, setUpVoice, turn, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { listLeadTasks, listTasks } from '@/lib/tasks/core';
import { sweepVoiceData } from '../retention';
import { settingsVersion } from '../settings-version';
import { VOICE_ACTION_NAMES } from './registry';
import { MAX_WRITES_PER_CALL } from './run';

interface Live { token: string; callId: string }
const DAY = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [{ start: '00:00', end: '24:00' }]]));

describe.skipIf(!fixtureDatabaseUrls())('in-call actions on PostgreSQL (ca2-b)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  let logged: string;

  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voiceactions' });
    a = await setUpVoice(pair.a); b = await setUpVoice(pair.b);
    await ensureFixtureAuthEnv();
    for (const t of [a, b]) await withTenant({ accountId: t.accountId, userId: t.users.owner.userId, role: 'admin' }, async (tx) => {
      await tx.$executeRaw`INSERT INTO appointment_settings(min_notice_minutes, horizon_days) VALUES(0, 60)`;
      const at = { location_id: t.ids.appointment_locations };
      await setHours(tx, t.accountId, t.users.owner.userId, { ...at, staff_id: null, hours: DAY });
      await setOfferings(tx, t.accountId, t.users.owner.userId, { ...at, service_id: t.ids.appointment_services, pooled: true, staff_ids: [] });
    });
  }, 60_000);
  afterAll(async () => { await cleanupTenants([a.accountId, b.accountId]); await closeFixture(); await disconnectDatabases(); });
  beforeEach(async () => {
    moment.tag = moment.booking = moment.send = moment.alert = null;
    for (const name of ['VOICE_AGENT_ENABLED', 'VOICE_ACTIONS_ENABLED', 'AI_ENABLED', 'TASKS_ON_LEADS_ENABLED']) vi.stubEnv(name, 'true');
    vi.stubEnv('VOICE_INTERNAL_SECRET', VOICE_TEST_SECRET); vi.stubEnv('VOICE_INTERNAL_SECRET_NEXT', '');
    vi.stubEnv('VOICE_MAX_LIVE_CALLS', '500'); vi.stubEnv('VOICE_MAX_LIVE_CALLS_PER_WORKSPACE', '500');
    vi.stubGlobal('fetch', async () => { throw new Error('network disabled in this test'); });
    logged = '';
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged += JSON.stringify(args); });
    meta.sendText.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    await resetVoice([a, b]);
    const ids = [[a.accountId, b.accountId]];
    await q("DELETE FROM appointments WHERE account_id = ANY($1::uuid[]) AND source = 'voice'", ids);
    for (const table of ['tasks', 'outbound_intents']) await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, ids);
    await q("DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[]) AND action LIKE 'voice.%'", ids);
    await q('UPDATE contacts SET opted_out_at = NULL, blocked_at = NULL WHERE id = ANY($1::uuid[])', [[a.contactId, b.contactId]]);
    await q('UPDATE conversations SET bot_paused = false, bot_paused_until = NULL, ai_autoreply_disabled = false, spam_at = NULL, assigned_agent_id = NULL WHERE account_id = ANY($1::uuid[])', ids);
    await q("UPDATE messages SET created_at = now() WHERE account_id = ANY($1::uuid[]) AND sender_type = 'customer'", ids);
    await q("UPDATE account_entitlement_overrides SET features = '{\"voice_agent\":true,\"appointments\":true}' WHERE account_id = ANY($1::uuid[])", ids);
    await allow(a, [...VOICE_ACTION_NAMES]); await allow(b, [...VOICE_ACTION_NAMES]);
  });
  afterEach(() => {
    expect(privateIn(logged)).toEqual([]);
    vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
  });

  const allow = (t: VoiceTenant, actions: string[]) => q('UPDATE voice_agent_profiles SET allowed_actions = $2 WHERE account_id = $1', [t.accountId, actions]);
  /** A live call. `whatsapp` needs no proof by the phone company; the contact is the workspace's own unless told otherwise. */
  async function live(t: VoiceTenant, o: { contact?: string | null; channel?: string; ringing?: boolean } = {}): Promise<Live> {
    const { callId, claim } = await claimedCall(t, o.channel ?? 'whatsapp');
    const contact = o.contact === undefined ? t.contactId : o.contact;
    if (contact) await q('UPDATE voice_calls SET contact_id = $2 WHERE id = $1', [callId, contact]);
    const { body } = await postVoice('claim', { claim, service_version: 'test-1' });
    if (!o.ringing) expect((await postVoice('turns', { turns: [turn(0)], events: [answered()] }, body.token)).status).toBe(200);
    return { token: body.token, callId };
  }
  const act = (call: Live, name: string, input: object, step: string = randomUUID()) => postVoice(`actions/${name}`, { step, input }, call.token);
  const newContact = async (t: VoiceTenant, phone = `9199${Math.floor(Math.random() * 1e8).toString().padStart(8, '0')}`) => (await q<{ id: string }>(
    "INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Other person') RETURNING id::text", [t.accountId, t.users.owner.userId, phone]))[0].id;
  const offer = (t: VoiceTenant) => ({ service_id: t.ids.appointment_services, location_id: t.ids.appointment_locations });
  /** Free times, some days from now: past the customer's cut-off, and on no day the clinic is closed. */
  async function slots(t: VoiceTenant, call: Live): Promise<string[]> {
    const { body } = await act(call, 'list_slots', { ...offer(t), days: 7, from_day: new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10) });
    expect(body).toMatchObject({ state: 'done', code: 'found' });
    return body.data.slots.map((s: { start_at: string }) => s.start_at);
  }
  const booked = (t: VoiceTenant) => q<{ id: string; status: string; contact_id: string; start_at: Date; source_ref: string }>(
    "SELECT id::text, status, contact_id::text, start_at, source_ref FROM appointments WHERE account_id = $1 AND source = 'voice'", [t.accountId]);
  const runs = (call: Live) => q<{ step: string; action: string; state: string; code: string; ref_id: string | null }>(
    'SELECT step, action, state, code, ref_id::text FROM voice_action_runs WHERE call_id = $1 ORDER BY created_at, id', [call.callId]);
  /** The row a dead process leaves behind: not kept busy any more, unless told so. */
  const crashed = (call: Live, step: string, action: string, input: object, busy = false) => q(
    `INSERT INTO voice_action_runs(account_id, call_id, step, action, state, code, input_hash, busy_until)
      VALUES($1, $2, $3, $4, 'started', 'x', $5, CASE WHEN $6 THEN now() + interval '5 seconds' ELSE now() END)`,
    [a.accountId, call.callId, step, action, createHash('sha256').update(JSON.stringify([a.accountId, call.callId, step, input])).digest('hex'), busy]);
  const setPayment = (on: boolean) => q('UPDATE appointment_services SET payment_required = $2, price_minor = CASE WHEN $2 THEN 50000 END, currency = CASE WHEN $2 THEN \'INR\' END WHERE id = $1',
    [a.ids.appointment_services, on]);
  const audits = (t: VoiceTenant) => q<{ user_id: string | null; metadata: Record<string, unknown> }>(
    "SELECT user_id::text, metadata FROM audit_logs WHERE account_id = $1 AND action = 'voice.action' ORDER BY created_at", [t.accountId]);

  describe('once per step', () => {
    it('books once for the same step, asked twice or twice at once, and answers the same', async () => {
      const call = await live(a), [start_at] = await slots(a, call), input = { ...offer(a), start_at };
      const first = await act(call, 'book_appointment', input, 'book-1');
      expect(first).toMatchObject({ status: 200, body: { state: 'done', code: 'booked', replayed: false, data: { service: 'Consult', start_at: new Date(start_at).toISOString(), status: 'confirmed' } } });
      expect(await act(call, 'book_appointment', input, 'book-1')).toMatchObject({ status: 200, body: { ...first.body, replayed: true } });
      expect(await booked(a)).toMatchObject([{ id: first.body.id, status: 'confirmed', contact_id: a.contactId, source_ref: `voice:${call.callId}:book-1` }]);

      const other = await live(b), [free] = await slots(b, other);
      const both = await Promise.all([1, 2].map(() => act(other, 'book_appointment', { ...offer(b), start_at: free }, 'same')));
      expect(both.map((r) => [r.status, r.body.state, r.body.id])).toEqual([[200, 'done', both[0].body.id], [200, 'done', both[0].body.id]]);
      expect(both.map((r) => r.body.replayed).sort()).toEqual([false, true]);
      expect(await booked(b)).toHaveLength(1);
      expect((await audits(b)).filter((row) => row.metadata.action === 'book_appointment')).toHaveLength(1);
    });
    it('a refusal is stored too, and what was written before it is not', async () => {
      const call = await live(a), [start_at] = await slots(a, call);
      expect((await act(call, 'book_appointment', { ...offer(a), start_at }, 'one')).body.state).toBe('done');
      const second = await act(call, 'book_appointment', { ...offer(a), start_at }, 'two');
      expect(second.body).toMatchObject({ state: 'refused', id: null, replayed: false });
      expect(['slot_unavailable', 'customer_conflict']).toContain(second.body.code);
      expect((await act(call, 'book_appointment', { ...offer(a), start_at }, 'two')).body).toMatchObject({ state: 'refused', code: second.body.code, replayed: true });
      expect(await booked(a)).toHaveLength(1);
    });
    it('a step belongs to one action', async () => {
      const call = await live(a);
      await act(call, 'create_task', { title: 'Call Mr Kumar back' }, 'x');
      expect(await act(call, 'hand_off', { reason: 'wants a person' }, 'x')).toMatchObject({ status: 409, body: { error: 'step_used' } });
    });
    it('moves a booking and opens a deal once for the same step', async () => {
      const call = await live(a, { contact: await newContact(a) }), free = await slots(a, call);
      const { body: made } = await act(call, 'book_appointment', { ...offer(a), start_at: free[4] });
      const moves = [await act(call, 'reschedule_appointment', { appointment_id: made.id, start_at: free[8] }, 'm'), await act(call, 'reschedule_appointment', { appointment_id: made.id, start_at: free[8] }, 'm')];
      expect(moves.map((r) => [r.body.state, r.body.code, r.body.replayed])).toEqual([['done', 'rescheduled', false], ['done', 'rescheduled', true]]);
      expect(await q("SELECT 1 FROM appointment_events WHERE appointment_id = $1 AND kind = 'rescheduled'", [made.id])).toHaveLength(1);
      const deals = await Promise.all([1, 2].map(() => act(call, 'create_deal', { stage_id: a.ids.pipeline_stages, title: 'Wedding order' }, 'd')));
      expect(deals.map((r) => [r.body.code, r.body.id, r.body.replayed]).sort()).toEqual([['created', deals[0].body.id, false], ['created', deals[0].body.id, true]]);
      expect(await q('SELECT 1 FROM deals WHERE title = $1 AND account_id = $2 AND id = $3', ['Wedding order', a.accountId, deals[0].body.id])).toHaveLength(1);
      expect((await audits(a)).filter((row) => row.metadata.action !== 'book_appointment')).toHaveLength(2);
    });
    it('a step whose process died is finished later, with its own input only; one still at work answers busy', async () => {
      const call = await live(a);
      await q('DELETE FROM contact_tags WHERE contact_id = $1', [a.contactId]);
      await crashed(call, 't', 'add_tag', { tag_id: a.ids.tags }, true);
      expect(await act(call, 'add_tag', { tag_id: a.ids.tags }, 't')).toMatchObject({ status: 503, body: { error: 'busy' } });
      await q('UPDATE voice_action_runs SET busy_until = now() WHERE call_id = $1', [call.callId]);
      expect(await act(call, 'add_tag', { tag_id: b.ids.tags }, 't')).toMatchObject({ status: 409, body: { error: 'step_used' } });
      expect((await act(call, 'add_tag', { tag_id: a.ids.tags }, 't')).body).toMatchObject({ state: 'done', code: 'tag_added' });
      expect(await q('SELECT 1 FROM contact_tags WHERE contact_id = $1', [a.contactId])).toHaveLength(1);
      expect((await act(call, 'add_tag', { tag_id: a.ids.tags }, 't2')).body).toMatchObject({ state: 'done', code: 'already_there' });
      expect(await q('SELECT 1 FROM voice_action_runs WHERE call_id = $1 AND (input_hash IS NOT NULL OR busy_until IS NOT NULL)', [call.callId])).toEqual([]);
    });
    it('a failure in a live process lets the next try through at once', async () => {
      const call = await live(a), input = { tag_id: a.ids.tags };
      moment.tag = () => { throw new Error('database gone'); };
      expect((await act(call, 'add_tag', input, 't')).status).toBe(500);
      moment.tag = null;
      expect((await act(call, 'add_tag', input, 't')).body.state).toBe('done');
    });
    it('a slow request keeps its step: a second one never works beside it', async () => {
      const call = await live(a), input = { tag_id: a.ids.tags };
      let release = () => {};
      let entered = 0;
      moment.tag = () => { entered += 1; return new Promise<void>((resolve) => { release = resolve; }); };
      const slow = act(call, 'add_tag', input, 't');
      await vi.waitFor(() => expect(entered).toBe(1), { timeout: 10_000 });
      // As if it had worked for longer than BUSY_SECONDS: its next sign of life takes the step again.
      await q('UPDATE voice_action_runs SET busy_until = now() WHERE call_id = $1', [call.callId]);
      await vi.waitFor(async () => expect(await q('SELECT 1 FROM voice_action_runs WHERE call_id = $1 AND busy_until > now()', [call.callId])).toHaveLength(1), { timeout: 10_000, interval: 200 });
      expect((await act(call, 'add_tag', input, 't')).status).toBe(503);
      release();
      expect((await slow).body.state).toBe('done');
      expect(entered).toBe(1);
    });
    it('a step nobody finished waits in Needs review, with its call for who may open it', async () => {
      const call = await live(a, { contact: null });
      await crashed(call, 'h', 'hand_off', { reason: 'x' });
      const list = (member: FixtureRole) => listNeedsReview(a.users[member].context);
      expect((await list('admin')).items).toEqual([]);
      await q('ALTER TABLE voice_action_runs DISABLE TRIGGER set_updated_at');
      await q("UPDATE voice_action_runs SET updated_at = now() - interval '11 minutes' WHERE call_id = $1", [call.callId]);
      await q('ALTER TABLE voice_action_runs ENABLE TRIGGER set_updated_at');
      const [item] = (await list('admin')).items;
      expect(item).toMatchObject({ kind: 'voice_action', reason: 'unfinished', contact: null, call_id: call.callId, voice_action: 'hand_off', can_send_again: false });
      expect((await list('agent')).items[0]).not.toHaveProperty('call_id');
      expect((await listNeedsReview(b.users.admin.context)).items).toEqual([]);
      await expect(resolveNeedsReview({ accountId: b.accountId, userId: b.users.admin.userId, role: 'admin' }, item.id, 'was_sent')).rejects.toMatchObject({ status: 404 });
      await resolveNeedsReview({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, item.id, 'was_sent');
      expect((await list('admin')).items).toEqual([]);
      expect(await runs(call)).toMatchObject([{ state: 'done', code: 'marked_done' }]);
    });
  });

  describe('which call may act', () => {
    const task = { title: 'Call back' };
    it('switched off: 404 on the route and the settings, and the session lists nothing', async () => {
      const call = await live(a, { ringing: true });
      vi.stubEnv('VOICE_ACTIONS_ENABLED', '');
      expect(await act(call, 'create_task', task)).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect((await postVoice('session', {}, call.token)).body.actions).toEqual([]);
      expect((await settings(a, 'GET')).status).toBe(404);
      vi.stubEnv('VOICE_ACTIONS_ENABLED', 'true');
      expect((await act(call, 'delete_contact', {})).status).toBe(404);
    });
    it('only a live, answered call that is proven, with a good token', async () => {
      const ringing = await live(a, { ringing: true });
      expect(await act(ringing, 'create_task', task)).toMatchObject({ status: 409, body: { error: 'not_answered' } });
      const ended = await live(a);
      await postVoice('finish', finish(), ended.token);
      expect(await act(ended, 'create_task', task)).toMatchObject({ status: 403, body: { error: 'action_not_allowed' } });
      const closed = await live(a);
      await q("UPDATE voice_calls SET status = 'completed', ended_at = now() WHERE id = $1", [closed.callId]);
      expect(await act(closed, 'create_task', task)).toMatchObject({ status: 409, body: { error: 'call_closed' } });
      expect((await act({ ...ended, token: `bvt_${'A'.repeat(43)}` }, 'create_task', task)).status).toBe(401);
      // An owner's own session opens nothing here.
      const staff = await signedRequest(a.users.owner, 'POST', `${FIXTURE_ORIGIN}/api/internal/voice/actions/create_task`, { step: 's', input: task });
      expect((await sendVoice('actions/create_task', staff)).body).toEqual({ error: 'bad_signature' });

      // A phone call the phone company did not confirm: it reads nothing and does nothing.
      const phone = await grantCall(a);
      await postVoice('turns', { turns: [], events: [answered()] }, phone.token);
      for (const [name, input] of [['create_task', task], ['list_slots', { ...offer(a) }]] as const)
        expect(await act(phone, name, input)).toMatchObject({ status: 409, body: { error: 'not_confirmed' } });
      expect((await postVoice('session', {}, phone.token)).body.actions).toEqual([]);
      await q('UPDATE voice_calls SET provider_confirmed_at = now() WHERE id = $1', [phone.callId]);
      expect((await act(phone, 'create_task', task)).body).toMatchObject({ state: 'done', code: 'created' });
      expect(await q('SELECT 1 FROM tasks WHERE account_id = $1', [a.accountId])).toHaveLength(1);
    });
    it('only what is on the agent\'s list, and nothing by default', async () => {
      expect((await q("SELECT column_default FROM information_schema.columns WHERE table_name = 'voice_agent_profiles' AND column_name = 'allowed_actions'"))[0].column_default).toMatch(/^'\{\}'/);
      await allow(a, ['create_task']);
      const call = await live(a);
      expect(await act(call, 'hand_off', { reason: 'x' })).toMatchObject({ status: 403, body: { error: 'action_not_allowed' } });
      expect((await act(call, 'create_task', task)).body.state).toBe('done');
      await allow(a, []);
      expect((await act(call, 'create_task', task)).status).toBe(403);
      expect((await postVoice('session', {}, call.token)).body.actions).toEqual([]);
    });
    it('stops with the plan, the line, and a feature the workspace does not have', async () => {
      const call = await live(a);
      const features = (value: object) => q('UPDATE account_entitlement_overrides SET features = $2 WHERE account_id = $1', [a.accountId, JSON.stringify(value)]);
      await features({ voice_agent: false });
      expect(await act(call, 'create_task', task)).toMatchObject({ status: 409, body: { error: 'plan_off' } });
      await features({ voice_agent: true, appointments: false });
      expect((await act(call, 'list_slots', offer(a))).body).toMatchObject({ state: 'refused', code: 'feature_off' });
      expect((await act(call, 'cancel_appointment', { appointment_id: a.appointmentId })).body).toMatchObject({ state: 'refused', code: 'feature_off' });
      expect((await q<{ status: string }>('SELECT status FROM appointments WHERE id = $1', [a.appointmentId]))[0].status).toBe('confirmed');
      await q('UPDATE voice_settings SET enabled = false WHERE account_id = $1', [a.accountId]);
      expect(await act(call, 'create_task', task)).toMatchObject({ status: 409, body: { error: 'line_off' } });
      await q('UPDATE voice_settings SET enabled = true WHERE account_id = $1', [a.accountId]);
      vi.stubEnv('AI_ENABLED', 'false');
      expect(await act(call, 'create_task', task)).toMatchObject({ status: 409, body: { error: 'voice_off' } });
      vi.stubEnv('AI_ENABLED', 'true');
      await q("INSERT INTO account_lifecycle(account_id, status, suspended_at, suspend_reason) VALUES($1, 'admin_suspended', now(), 'test')", [a.accountId]);
      expect(await act(call, 'create_task', task)).toMatchObject({ status: 409, body: { error: 'workspace_suspended' } });
      expect(await q('SELECT 1 FROM tasks WHERE account_id = $1', [a.accountId])).toEqual([]);
    });
    it('at most so many changes per call, and three messages', async () => {
      const call = await live(a);
      for (let i = 0; i < 3; i++) expect((await act(call, 'send_whatsapp', { text: `Our address, part ${i}` })).body.code).toBe('sent');
      expect(await act(call, 'send_whatsapp', { text: 'One more' })).toMatchObject({ status: 409, body: { error: 'action_limit' } });
      for (let i = 3; i < MAX_WRITES_PER_CALL; i++) expect((await act(call, 'create_task', task, `s${i}`)).status).toBe(200);
      expect(await act(call, 'create_task', task)).toMatchObject({ status: 409, body: { error: 'action_limit' } });
      // Reads still work, and a step that was done is still answered.
      expect((await act(call, 'customer_facts', {})).status).toBe(200);
      expect((await act(call, 'create_task', task, 's3')).body).toMatchObject({ state: 'done', replayed: true });
    });
    it('a browser test reads, and changes nothing', async () => {
      const call = await live(a, { channel: 'web_test', contact: null });
      const [start_at] = await slots(a, call);
      for (const [name, input] of [['book_appointment', { ...offer(a), start_at }], ['create_task', task], ['send_whatsapp', { text: 'Hello' }], ['hand_off', { reason: 'x' }]] as const)
        expect((await act(call, name, input)).body).toMatchObject({ state: 'simulated', code: 'test_call', id: null });
      expect([await booked(a), await q('SELECT 1 FROM tasks WHERE account_id = $1', [a.accountId]), meta.sendText.mock.calls]).toEqual([[], [], []]);
      expect((await postVoice('session', {}, call.token)).body.actions.map((x: { name: string }) => x.name)).toEqual(VOICE_ACTION_NAMES);
    });
    it('an unknown caller gets only what needs no contact', async () => {
      const call = await live(a, { contact: null });
      expect((await postVoice('session', {}, call.token)).body.actions.map((x: { name: string }) => x.name)).toEqual(['list_slots', 'create_task', 'hand_off']);
      const [start_at] = await slots(a, call);
      for (const [name, input] of [['customer_facts', {}], ['book_appointment', { ...offer(a), start_at }], ['add_tag', { tag_id: a.ids.tags }], ['send_whatsapp', { text: 'Hi' }],
        ['create_deal', { stage_id: a.ids.pipeline_stages, title: 'Big order' }]] as const)
        expect((await act(call, name, input)).body).toMatchObject({ state: 'refused', code: 'no_contact' });
      expect((await act(call, 'hand_off', { reason: 'Asked for a person' })).body).toMatchObject({ state: 'done', code: 'handed_off' });
      expect(await q('SELECT title, contact_id FROM tasks WHERE account_id = $1', [a.accountId])).toEqual([{ title: 'Asked for a person', contact_id: null }]);
    });
    it('staff reach an unknown caller through the call, and nobody is promised a call back without a number', async () => {
      const hidden = await live(a, { contact: null });
      expect((await act(hidden, 'create_task', task)).body.data).toEqual({ staff_can_reply: false });
      const call = await live(a, { contact: null });
      await q("UPDATE voice_calls SET remote_phone = '919811100022' WHERE id = $1", [call.callId]);
      const { body } = await act(call, 'hand_off', { reason: 'Asked for a person' }, 'h');
      expect(body).toMatchObject({ state: 'done', data: { staff_can_reply: true } });
      expect((await act(call, 'hand_off', { reason: 'Asked for a person' }, 'h')).body).toMatchObject({ replayed: true, data: { staff_can_reply: true } });
      const seen = (member: FixtureRole) => withTenant(a.users[member].context, async (tx) => [
        (await listLeadTasks(tx, a.accountId, { id: body.id }))[0].voice_call_id, (await listTasks(tx, a.accountId, {})).find((row) => row.id === body.id)?.voice_call_id]);
      // Without a chat only owners and admins may open the call.
      expect(await seen('admin')).toEqual([call.callId, call.callId]);
      expect(await seen('agent')).toEqual([null, null]);
      expect(JSON.stringify(await q('SELECT title, note FROM tasks WHERE id = $1', [body.id]))).not.toContain('9811100022');
    });
  });

  describe('whose data', () => {
    it('refuses ids of another workspace and changes nothing there', async () => {
      const call = await live(a), [start_at] = await slots(a, call);
      const foreign = async (name: string, input: object) => {
        const { status, body } = await act(call, name, input);
        expect([name, status, body.state], JSON.stringify(body)).toEqual([name, 200, 'refused']);
        return body.code;
      };
      expect(await foreign('list_slots', offer(b))).toBe('not_found');
      expect(await foreign('list_slots', { ...offer(a), service_id: b.ids.appointment_services })).toBe('not_found');
      expect(await foreign('book_appointment', { ...offer(b), start_at })).toBe('not_found');
      expect(await foreign('cancel_appointment', { appointment_id: b.appointmentId })).toBe('not_found');
      expect(await foreign('reschedule_appointment', { appointment_id: b.appointmentId, start_at })).toBe('not_found');
      expect(await foreign('add_tag', { tag_id: b.ids.tags })).toBe('not_found');
      expect(await foreign('create_deal', { stage_id: b.ids.pipeline_stages, title: 'Deal' })).toBe('not_found');
      expect(await foreign('move_deal', { stage_id: b.ids.pipeline_stages })).toBe('not_found');
      expect((await q<{ status: string }>('SELECT status FROM appointments WHERE id = $1', [b.appointmentId]))[0].status).toBe('confirmed');
      expect(await booked(b)).toEqual([]);
    });
    it('refuses the booking and the deal of another contact of the same workspace', async () => {
      const stranger = await live(a, { contact: await newContact(a) }), [start_at] = await slots(a, stranger);
      for (const [name, input] of [['cancel_appointment', {}], ['reschedule_appointment', { start_at }], ['list_slots', {}]] as const)
        expect((await act(stranger, name, { appointment_id: a.appointmentId, ...input })).body).toMatchObject({ state: 'refused', code: 'not_found' });
      expect((await act(stranger, 'move_deal', { stage_id: a.ids.pipeline_stages })).body).toMatchObject({ state: 'refused', code: 'no_deal' });
    });
    it('takes no contact, workspace or phone number from the model, and no input out of bounds', async () => {
      const call = await live(a);
      for (const [name, input] of [['create_task', { title: 'x', contact_id: b.contactId }], ['create_task', { title: 'x'.repeat(201) }], ['create_task', { title: 'a\u0000b' }],
        ['send_whatsapp', { text: 'Hi', phone: '919999999999' }], ['send_whatsapp', { text: 'x'.repeat(1_001) }], ['list_slots', { ...offer(a), days: 8 }], ['list_slots', {}],
        ['add_tag', { tag_id: "x' OR 1=1" }], ['cancel_appointment', { appointment_id: a.appointmentId, account_id: b.accountId }]] as const)
        expect(await act(call, name, input), name).toMatchObject({ status: 422, body: { error: 'invalid' } });
      expect((await act(call, 'create_task', { title: 'x' }, 'a step with spaces')).status).toBe(422);
      expect(await runs(call)).toEqual([]);
    });
    it('moves and cancels the caller\'s own booking, and keeps the cut-off for customers', async () => {
      const call = await live(a), free = await slots(a, call);
      const { body: made } = await act(call, 'book_appointment', { ...offer(a), start_at: free[0] });
      const session = (await postVoice('session', {}, call.token)).body.actions.find((x: { name: string }) => x.name === 'cancel_appointment');
      expect(session.choices.map((c: { appointment_id: string }) => c.appointment_id)).toContain(made.id);
      expect((await act(call, 'list_slots', { appointment_id: made.id, days: 7 })).body.code).toBe('found');
      expect((await act(call, 'reschedule_appointment', { appointment_id: made.id, start_at: free[3] })).body)
        .toMatchObject({ state: 'done', code: 'rescheduled', id: made.id, data: { start_at: new Date(free[3]).toISOString() } });
      expect((await act(call, 'cancel_appointment', { appointment_id: made.id })).body).toMatchObject({ state: 'done', code: 'cancelled', data: { status: 'cancelled' } });
      expect((await act(call, 'cancel_appointment', { appointment_id: made.id })).body).toMatchObject({ state: 'refused', code: 'conflict' });

      const { body: soon } = await act(call, 'book_appointment', { ...offer(a), start_at: free[1] });
      await q("UPDATE appointments SET start_at = now() + interval '30 minutes', end_at = now() + interval '1 hour' WHERE id = $1", [soon.id]);
      expect((await act(call, 'cancel_appointment', { appointment_id: soon.id })).body.state).toBe('refused');
    });
    it('does not take a paid service, which the caller could not pay for in the call', async () => {
      const call = await live(a), [start_at] = await slots(a, call);
      await setPayment(true);
      try {
        expect((await act(call, 'book_appointment', { ...offer(a), start_at })).body).toMatchObject({ state: 'refused', code: 'payment_required' });
        // Turned on between the check and the booking, in a workspace that can take the money: it becomes a hold, and that goes.
        await setPayment(false);
        await q("UPDATE account_entitlement_overrides SET features = features || '{\"storefront\":true}' WHERE account_id = $1", [a.accountId]);
        await q("INSERT INTO payment_providers(account_id, provider, mode, key_id, key_secret_enc) VALUES($1, 'razorpay', 'test', 'rzp_test_VOICE', 'enc') ON CONFLICT DO NOTHING", [a.accountId]);
        moment.booking = () => setPayment(true);
        expect((await act(call, 'book_appointment', { ...offer(a), start_at })).body).toMatchObject({ state: 'refused', code: 'payment_required', id: null });
        expect(await booked(a)).toEqual([]);
        expect(await q("SELECT 1 FROM jobs WHERE tenant_id = $1 AND type = 'appointments.payment_link'", [a.accountId])).toEqual([]);
      } finally {
        await q("DELETE FROM payment_providers WHERE account_id = $1 AND key_id = 'rzp_test_VOICE'", [a.accountId]);
        await setPayment(false);
      }
    });
    it('deals: keeps one open deal per pipeline and moves the caller\'s own', async () => {
      const call = await live(a);
      expect((await act(call, 'create_deal', { stage_id: a.ids.pipeline_stages, title: 'Second' })).body).toMatchObject({ state: 'done', code: 'already_there', id: a.ids.deals });
      const [{ id: next }] = await q<{ id: string }>("INSERT INTO pipeline_stages(account_id, pipeline_id, name, position) VALUES($1, $2, 'Next', 2) RETURNING id::text", [a.accountId, a.ids.pipelines]);
      expect((await act(call, 'move_deal', { stage_id: next })).body).toMatchObject({ state: 'done', code: 'moved', id: a.ids.deals });
      expect((await act(call, 'move_deal', { stage_id: next })).body.code).toBe('already_there');
      expect(await q('SELECT stage_id::text, status FROM deals WHERE id = $1', [a.ids.deals])).toEqual([{ stage_id: next, status: 'open' }]);
      const fresh = await live(a, { contact: await newContact(a) });
      expect((await act(fresh, 'create_deal', { stage_id: next, title: 'Wedding order' })).body).toMatchObject({ state: 'done', code: 'created' });
    });
    it('customer facts hold no link, and audit rows no words', async () => {
      const call = await live(a);
      const { body } = await act(call, 'customer_facts', { question: 'When is my booking?' });
      expect(body).toMatchObject({ state: 'done', code: 'found' });
      expect(body.data.facts).not.toMatch(/https?:/);
      await act(call, 'create_task', { title: 'Mr Kumar wants a red saree' });
      const rows = await audits(a);
      expect(rows).toMatchObject([{ user_id: null, metadata: { call_id: call.callId, contact_id: a.contactId, action: 'create_task', state: 'done', code: 'created' } }]);
      expect(JSON.stringify([rows, await runs(call)])).not.toMatch(/Kumar|saree/);
    });
    it('hand-off: a task, and the chat paused for the AI', async () => {
      const call = await live(a);
      expect((await act(call, 'hand_off', { reason: 'Complaint about an order' })).body).toMatchObject({ state: 'done', code: 'handed_off' });
      expect(await q('SELECT title, contact_id::text FROM tasks WHERE account_id = $1', [a.accountId])).toEqual([{ title: 'Complaint about an order', contact_id: a.contactId }]);
      const [chat] = await q<{ bot_paused: boolean; ai_handoff_summary: string }>('SELECT bot_paused, ai_handoff_summary FROM conversations WHERE id = $1', [a.conversationId]);
      expect(chat.bot_paused).toBe(true);
      expect(chat.ai_handoff_summary).not.toContain('Complaint');
      expect((await act(call, 'send_whatsapp', { text: 'Hello' })).body).toMatchObject({ state: 'refused', code: 'staff_handling' });
    });
    const noTasks = async () => {
      vi.stubEnv('TASKS_ON_LEADS_ENABLED', '');
      await q("UPDATE account_entitlement_overrides SET features = '{\"voice_agent\":true,\"appointments\":false}' WHERE account_id = $1", [a.accountId]);
    };
    it('hand-off without tasks: a pause whose alert failed or reached nobody told no staff', async () => {
      await noTasks();
      const chat = async () => (await q('SELECT bot_paused, ai_handoff_summary FROM conversations WHERE id = $1', [a.conversationId]))[0];
      const wake = () => q('UPDATE conversations SET bot_paused = false, ai_autoreply_disabled = false WHERE id = $1', [a.conversationId]);
      const call = await live(a), ask = async (on = call) => (await act(on, 'hand_off', { reason: 'Complaint' })).body;
      const alerts = () => q('SELECT user_id FROM notifications WHERE account_id = $1 AND conversation_id = $2 AND created_at > now() - interval \'1 minute\' AND dedupe_key = (SELECT \'handoff-unassigned:\' || id || \':\' || floor(extract(epoch FROM ai_handoff_at) * 1000)::bigint FROM conversations WHERE id = $2)', [a.accountId, a.conversationId]);
      moment.alert = () => { throw new Error('alert failed'); };
      expect(await ask()).toMatchObject({ state: 'refused', code: 'staff_not_told' });
      expect([(await chat()).bot_paused, await alerts()]).toEqual([true, []]);
      // A call that was not there when the chat was paused does not speak for it.
      moment.alert = null;
      expect(await ask(await live(a))).toMatchObject({ state: 'refused', code: 'staff_not_told' });
      expect(await alerts()).toEqual([]);
      // The next try makes the missing alert, once for each member.
      await crashed(call, 'again', 'hand_off', { reason: 'Complaint' });
      expect((await act(call, 'hand_off', { reason: 'Complaint' }, 'again')).body).toMatchObject({ state: 'done', code: 'handed_off' });
      const members = (await alerts()).length;
      expect(members).toBeGreaterThan(0);
      expect(await ask()).toMatchObject({ state: 'done', code: 'handed_off' });
      expect(await alerts()).toHaveLength(members);
      // An alert that fails once is made again in the same step.
      await wake();
      let failed = 0;
      moment.alert = () => { if (!failed++) throw new Error('alert failed'); };
      expect(await ask()).toMatchObject({ state: 'done', code: 'handed_off' });
      expect([failed, (await alerts()).length]).toEqual([2, members]);
      moment.alert = null;
      await wake();
      await q(`INSERT INTO notification_preferences(account_id, user_id, event, in_app, email, push)
        SELECT account_id, user_id, 'handoff_unassigned', false, false, false FROM account_memberships WHERE account_id = $1`, [a.accountId]);
      expect(await ask()).toMatchObject({ state: 'refused', code: 'staff_not_told' });
      // By email alone they are told.
      await q("UPDATE notification_preferences SET email = true WHERE account_id = $1 AND event = 'handoff_unassigned'", [a.accountId]);
      await wake();
      expect(await ask()).toMatchObject({ state: 'done', code: 'handed_off' });
      // A push alone tells only a member who has a device for it.
      await q("UPDATE notification_preferences SET email = false, push = true WHERE account_id = $1 AND event = 'handoff_unassigned'", [a.accountId]);
      await wake();
      expect(await ask()).toMatchObject({ state: 'refused', code: 'staff_not_told' });
      await q("INSERT INTO push_subscriptions(account_id, user_id, endpoint, p256dh, auth) VALUES($1, $2, 'https://push.example.invalid/x', $3, $4)", [a.accountId, a.users.agent.userId, 'B'.repeat(87), 'a'.repeat(22)]);
      await wake();
      expect(await ask()).toMatchObject({ state: 'done', code: 'handed_off' });
      await q('DELETE FROM push_subscriptions WHERE account_id = $1', [a.accountId]);
      await q("DELETE FROM notification_preferences WHERE account_id = $1 AND event = 'handoff_unassigned'", [a.accountId]);
    });
    it('hand-off without tasks: the note names no task, and clearing the messages does not untell staff', async () => {
      await noTasks();
      const call = await live(a), ask = async (on = call) => (await act(on, 'hand_off', { reason: 'Complaint' })).body;
      expect(await ask()).toMatchObject({ state: 'done', code: 'handed_off' });
      const [{ ai_handoff_summary: note }] = await q<{ ai_handoff_summary: string }>('SELECT ai_handoff_summary FROM conversations WHERE id = $1', [a.conversationId]);
      expect(note).toContain('See the call');
      expect(note).not.toMatch(/task/i);
      // As Clear messages leaves the chat (resetPreview in chat-delete-job.ts).
      await q('UPDATE conversations SET ai_handoff_summary = NULL WHERE id = $1', [a.conversationId]);
      expect(await ask()).toMatchObject({ state: 'done', code: 'handed_off' });
      expect(await ask(await live(a))).toMatchObject({ state: 'refused', code: 'staff_not_told' });
    });
    it('hand-off without tasks: done only when it paused the chat, which alerts staff', async () => {
      await noTasks();
      const chat = (change: string) => q(`UPDATE conversations SET ${change} WHERE id = $1`, [a.conversationId]);
      const call = await live(a), ask = async () => (await act(call, 'hand_off', { reason: 'Complaint' })).body;
      await chat(`assigned_agent_id = '${a.users.agent.userId}'`);
      expect(await ask()).toMatchObject({ state: 'refused', code: 'staff_not_told', id: null, data: null });
      expect((await q('SELECT bot_paused FROM conversations WHERE id = $1', [a.conversationId]))[0].bot_paused).toBe(false);
      await chat('assigned_agent_id = NULL, ai_autoreply_disabled = true');
      expect((await ask()).code).toBe('staff_not_told');
      await chat("ai_autoreply_disabled = false, bot_paused = true, ai_handoff_summary = 'An earlier one', ai_handoff_at = now()");
      expect((await ask()).code).toBe('staff_not_told');
      // A timed pause that is over is no pause.
      await chat('bot_paused = false');
      // The mark lets the trigger keep a timed pause as it is written.
      await q(`WITH mark AS MATERIALIZED (SELECT set_config('app.pause_explicit', 'on', true) AS x) UPDATE conversations
        SET bot_paused = true, bot_paused_until = now() - interval '1 hour' FROM mark WHERE id = $1 AND mark.x = 'on'`, [a.conversationId]);
      expect((await q('SELECT 1 FROM conversations WHERE id = $1 AND bot_paused_until < now()', [a.conversationId]))).toHaveLength(1);
      expect(await ask()).toMatchObject({ state: 'done', code: 'handed_off', id: null, data: { staff_can_reply: true } });
      // A step of this call finished after a crash finds the pause it made; another call was not heard.
      await crashed(call, 'late', 'hand_off', { reason: 'Complaint' });
      expect((await act(call, 'hand_off', { reason: 'Complaint' }, 'late')).body).toMatchObject({ state: 'done', code: 'handed_off' });
      expect((await act(await live(a), 'hand_off', { reason: 'Complaint' })).body).toMatchObject({ state: 'refused', code: 'staff_not_told' });
      expect((await q('SELECT bot_paused, bot_paused_until FROM conversations WHERE id = $1', [a.conversationId]))[0]).toEqual({ bot_paused: true, bot_paused_until: null });
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
      await chat('bot_paused = false, ai_autoreply_disabled = false, spam_at = now()');
      expect(await ask()).toMatchObject({ state: 'refused', code: 'staff_not_told' });
      expect((await act(await live(a, { contact: null }), 'hand_off', { reason: 'x' })).body).toMatchObject({ state: 'refused', code: 'staff_not_told' });
      expect(await q('SELECT 1 FROM tasks WHERE account_id = $1', [a.accountId])).toEqual([]);
    });
  });

  describe('WhatsApp', () => {
    const say = (call: Live, text = 'Our shop is at MG Road, open 10 to 6.', step?: string) => act(call, 'send_whatsapp', { text }, step);
    it('sends once per step, marked as an AI message and without links', async () => {
      const call = await live(a);
      expect((await say(call, 'See https://evil.example/x for our address', 'w')).body).toMatchObject({ state: 'done', code: 'sent' });
      expect((await say(call, 'See https://evil.example/x for our address', 'w')).body).toMatchObject({ state: 'done', code: 'sent', replayed: true });
      expect(meta.sendText).toHaveBeenCalledTimes(1);
      expect(meta.sendText.mock.calls[0][0].text).not.toContain('evil');
      expect(await q("SELECT ai_generated, sender_type FROM messages WHERE conversation_id = $1 AND content_text LIKE 'See%'", [a.conversationId])).toEqual([{ ai_generated: true, sender_type: 'bot' }]);
      expect(JSON.stringify(await q('SELECT * FROM outbound_intents WHERE account_id = $1', [a.accountId]))).not.toContain('address');
    });
    it.each([
      ['opted_out', () => q('UPDATE contacts SET opted_out_at = now() WHERE id = $1', [a.contactId])],
      ['blocked', () => q('UPDATE contacts SET blocked_at = now() WHERE id = $1', [a.contactId])],
      ['window_closed', () => q("UPDATE messages SET created_at = now() - interval '25 hours' WHERE account_id = $1 AND sender_type = 'customer'", [a.accountId])],
      ['staff_handling', () => q('UPDATE conversations SET bot_paused = true WHERE id = $1', [a.conversationId])],
      ['staff_handling', () => q('UPDATE conversations SET assigned_agent_id = $2 WHERE id = $1', [a.conversationId, a.users.agent.userId])],
      ['staff_handling', () => q('UPDATE conversations SET ai_autoreply_disabled = true WHERE id = $1', [a.conversationId])],
    ])('refuses: %s', async (code, given) => {
      const call = await live(a);
      await given();
      expect((await say(call, undefined, 'w')).body).toMatchObject({ state: 'refused', code });
      expect((await say(call, undefined, 'w')).body).toMatchObject({ state: 'refused', code, replayed: true });
      expect(meta.sendText).not.toHaveBeenCalled();
    });
    it.each([
      ['a takeover', () => q('UPDATE conversations SET assigned_agent_id = $2 WHERE id = $1', [a.conversationId, a.users.agent.userId]), 'staff_handling'],
      ['a STOP', () => q('UPDATE contacts SET opted_out_at = now() WHERE id = $1', [a.contactId]), 'opted_out'],
    ])('%s between the check and the send stops it', async (_, given, code) => {
      const call = await live(a);
      moment.send = given;
      expect((await say(call, undefined, 'w')).body).toMatchObject({ state: 'refused' });
      expect(meta.sendText).not.toHaveBeenCalled();
      expect((await say(call)).body.code).toBe(code);
    });
    it('the same step twice at once sends once', async () => {
      const call = await live(a);
      meta.sendText.mockImplementation(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); return { messageId: `wamid.${randomUUID()}` }; });
      const both = await Promise.all([say(call, undefined, 'w'), say(call, undefined, 'w')]);
      expect(both.map((r) => r.body.code ?? r.body.error).sort()).toEqual(['busy', 'sent']);
      expect((await say(call, undefined, 'w')).body).toMatchObject({ state: 'done', code: 'sent', replayed: true });
      expect(meta.sendText).toHaveBeenCalledTimes(1);
    });
    it('a process that died before the send is claimed sends later, once; one that died after it never sends again', async () => {
      const call = await live(a), text = 'Our shop is at MG Road.';
      await crashed(call, 'before', 'send_whatsapp', { text });
      // While that is open, a new step could send the same words twice.
      expect((await say(call, text, 'new')).body).toMatchObject({ state: 'refused', code: 'earlier_unclear' });
      expect((await say(call, text, 'before')).body).toMatchObject({ state: 'done', code: 'sent' });
      expect((await say(call, text, 'before')).body).toMatchObject({ state: 'done', replayed: true });
      expect(meta.sendText).toHaveBeenCalledTimes(1);

      const second = await live(a);
      await crashed(second, 'after', 'send_whatsapp', { text });
      await q("INSERT INTO outbound_intents(account_id, idempotency_key, status, updated_at) VALUES($1::uuid, $1 || ':voice-action:' || $2 || ':after', 'dispatching', now() - interval '11 minutes')", [a.accountId, second.callId]);
      expect((await say(second, text, 'after')).body).toMatchObject({ state: 'uncertain', code: 'outcome_unknown' });
      expect((await say(second, text)).body).toMatchObject({ state: 'refused', code: 'earlier_unclear' });
      expect(meta.sendText).toHaveBeenCalledTimes(1);
      expect((await listNeedsReview(a.users.admin.context)).items).toMatchObject([{ kind: 'other', reason: 'stuck_sending', contact: { id: a.contactId } }]);
    });
    /** A caller with a chat of their own inside the 24-hour window. */
    async function ownChat(): Promise<{ contact: string; chat: string }> {
      const contact = await newContact(a);
      const [{ id: chat }] = await q<{ id: string }>(`INSERT INTO conversations(account_id, user_id, contact_id, channel, whatsapp_config_id, last_message_at)
        SELECT account_id, user_id, $2, 'whatsapp', whatsapp_config_id, now() FROM conversations WHERE id = $1 RETURNING id::text`, [a.conversationId, contact]);
      await q("INSERT INTO messages(account_id, conversation_id, sender_type, content_type, content_text) VALUES($1, $2, 'customer', 'text', 'Hello')", [a.accountId, chat]);
      return { contact, chat };
    }
    it('goes on without a chat that was deleted during the call', async () => {
      const { contact, chat } = await ownChat(), call = await live(a, { contact }), [start_at] = await slots(a, call);
      await q('UPDATE voice_calls SET conversation_id = $2 WHERE id = $1', [call.callId, chat]);
      // The delete holds the chat while the action arrives, and then unties the call: no deadlock, and a booking without a chat.
      const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
      await client.connect();
      let made: ReturnType<typeof act>;
      try {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [chat]);
        made = act(call, 'book_appointment', { ...offer(a), start_at });
        await vi.waitFor(async () => expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).not.toEqual([]), { timeout: 10_000, interval: 50 });
        await client.query('DELETE FROM conversations WHERE id = $1', [chat]);
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
      const { body } = await made;
      expect(body).toMatchObject({ state: 'done', code: 'booked' });
      expect(await q('SELECT conversation_id FROM appointments WHERE id = $1', [body.id])).toEqual([{ conversation_id: null }]);
      expect((await say(call)).body).toMatchObject({ state: 'refused', code: 'no_chat' });
      expect((await act(call, 'hand_off', { reason: 'Wants a person' })).body).toMatchObject({ state: 'done', code: 'handed_off', data: { staff_can_reply: true } });
      expect(meta.sendText).not.toHaveBeenCalled();
    });
    it('an unclear text keeps its customer when the chat and the call are deleted, and an erasure still finds it', async () => {
      const { contact, chat } = await ownChat(), call = await live(a, { contact });
      meta.sendText.mockRejectedValueOnce(new Error('socket hang up'));
      expect((await say(call, undefined, 'lost')).body.state).toBe('uncertain');
      expect((await listNeedsReview(a.users.admin.context)).items).toMatchObject([{ contact: { id: contact }, conversation_id: chat }]);
      await q('DELETE FROM conversations WHERE id = $1', [chat]);
      await q('DELETE FROM voice_calls WHERE id = $1', [call.callId]);
      expect((await listNeedsReview(a.users.admin.context)).items).toMatchObject([{ contact: { id: contact }, conversation_id: null }]);
      await q(`UPDATE outbound_intents SET result = '{"text":"private"}' WHERE account_id = $1`, [a.accountId]);
      await runContactErasure(a.accountId, { contactId: contact, requestedBy: a.users.admin.userId }, randomUUID());
      expect(await q('SELECT status, result FROM outbound_intents WHERE account_id = $1', [a.accountId])).toEqual([{ status: 'unknown', result: {} }]);
    });
    it('a contact without a chat, and a claim the AI may never make', async () => {
      expect((await say(await live(a, { contact: await newContact(a) }))).body).toMatchObject({ state: 'refused', code: 'no_chat' });
      expect((await say(await live(a), 'Your refund has been processed.')).body).toMatchObject({ state: 'refused', code: 'text_not_allowed' });
      expect(meta.sendText).not.toHaveBeenCalled();
    });
    it('Meta\'s own refusal is final; a lost answer waits in Needs review and is never sent again', async () => {
      const call = await live(a);
      meta.sendText.mockRejectedValueOnce(new MetaApiError('refused', { httpStatus: 400 } as never));
      expect((await say(call, undefined, 'no')).body).toMatchObject({ state: 'refused', code: 'provider_refused' });
      meta.sendText.mockReset().mockRejectedValue(new Error('socket hang up'));
      expect((await say(call, undefined, 'lost')).body).toMatchObject({ state: 'uncertain', code: 'outcome_unknown' });
      expect((await say(call, undefined, 'lost')).body.state).toBe('uncertain');
      expect(meta.sendText).toHaveBeenCalledTimes(1);
      const { items } = await listNeedsReview(a.users.admin.context);
      expect(items).toMatchObject([{ kind: 'other', reason: 'outcome_unknown', contact: { id: a.contactId }, conversation_id: a.conversationId, can_send_again: false }]);
      await resolveNeedsReview({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, items[0].id, 'was_sent');
      expect((await say(call, undefined, 'lost')).body).toMatchObject({ state: 'done', code: 'sent' });
      expect(meta.sendText).toHaveBeenCalledTimes(1);
      expect((await runs(call)).map((r) => [r.step, r.state])).toEqual([['no', 'refused'], ['lost', 'done']]);
    });
  });

  it('the session tells the model its tools with their input, and choices of this workspace only', async () => {
    const { actions } = (await postVoice('session', {}, (await live(a)).token)).body;
    expect(actions.map((x: { name: string }) => x.name)).toEqual(VOICE_ACTION_NAMES);
    const book = actions.find((x: { name: string }) => x.name === 'book_appointment');
    expect(book).toMatchObject({ input_schema: { type: 'object', required: ['service_id', 'location_id', 'start_at'], additionalProperties: false },
      choices: [{ ...offer(a), service: 'Consult', location: 'Office', minutes: 30 }] });
    const text = JSON.stringify(actions);
    for (const id of [b.ids.tags, b.ids.pipeline_stages, b.ids.appointment_services, b.appointmentId]) expect(text).not.toContain(id);
    expect(text).toContain(a.ids.tags);
    // The date, in the workspace's zone, only where the model must work out a day itself.
    const dated = actions.filter((x: { description: string }) => x.description.includes('Today is '));
    expect(dated.map((x: { name: string }) => x.name)).toEqual(['list_slots', 'create_task']);
    const zone = 'Asia/Kolkata', at = (o: object) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, ...o }).format(new Date());
    expect(dated[1].description).toContain(`Today is ${at({ weekday: 'long' })}, ${at({})}, in the time zone ${zone} (GMT+05:30).`);
  });

  /** A save without a version of its own sends the one stored now, as a screen that has just read the list. */
  async function settings(t: VoiceTenant, method: 'GET' | 'PUT', given?: object, role: FixtureRole = 'admin', agentId = t.agentId) {
    const [row] = await q<{ list: string[] }>('SELECT allowed_actions AS list FROM voice_agent_profiles WHERE agent_id = $1', [agentId]);
    const body = given && { version: settingsVersion(row?.list ?? []), ...given };
    const request = await signedRequest(t.users[role], method, `${FIXTURE_ORIGIN}/api/voice/agents/${agentId}/actions`, body);
    setRouteHeader(request.headers, new URL(request.url).pathname); // A custom role is read by the route's area.
    const response = await callRoute((method === 'GET' ? settingsRead : settingsSave) as Parameters<typeof callRoute>[0], request, { id: agentId });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any reply shape: the tests assert the fields.
    return { status: response.status, body: await response.json() as any };
  }
  it('settings: an admin chooses, an agent reads, and a custom role switches on only what it may do itself', async () => {
    await allow(a, []);
    expect((await settings(a, 'PUT', { actions: ['book_appointment', 'create_task'] })).body).toMatchObject({ actions: ['book_appointment', 'create_task'], can_edit: true });
    expect(await q("SELECT metadata FROM audit_logs WHERE account_id = $1 AND action = 'voice.actions.updated'", [a.accountId]))
      .toEqual([{ metadata: { actions: ['book_appointment', 'create_task'], actions_before: [] } }]);
    const read = await settings(a, 'GET', undefined, 'agent');
    expect(read.body).toMatchObject({ actions: ['book_appointment', 'create_task'], can_edit: false });
    expect(read.body.options.map((o: { name: string }) => o.name)).toEqual(VOICE_ACTION_NAMES);
    expect(read.body.options.every((o: { can_turn_on: boolean }) => !o.can_turn_on)).toBe(true);
    expect((await settings(a, 'PUT', { actions: [] }, 'agent')).status).toBe(403);
    for (const actions of [['drop_table'], ['create_task', 'create_task'], 'create_task']) expect((await settings(a, 'PUT', { actions })).status).toBe(400);
    expect((await settings(a, 'PUT', { actions: [] }, 'admin', b.agentId)).status).toBe(404);

    const access: CustomRole['access'] = { calls: 'admin', ai: 'admin', settings: 'admin', appointments: 'viewer', tasks: 'agent', contacts: 'viewer', deals: 'none', chats: 'none' };
    const [{ id: role }] = await q<{ id: string }>('INSERT INTO account_roles(account_id, name, base_role, access) VALUES($1, $2, $3, $4) RETURNING id::text',
      [a.accountId, `Role ${randomUUID().slice(0, 8)}`, 'admin', JSON.stringify(access)]);
    const as = (standing: string, custom: string | null) => q('UPDATE account_memberships SET role = $3, custom_role_id = $4 WHERE account_id = $1 AND user_id = $2', [a.accountId, a.users.agent.userId, standing, custom]);
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    await as(standingRole({ baseRole: 'admin', access }), role);
    clearSessionCacheForTests();
    try {
      const save = async (...actions: string[]) => (await settings(a, 'PUT', { actions }, 'agent')).status;
      // What was on may stay on; bookings only to look at, deals and chats not at all.
      expect(await save('book_appointment', 'create_task', 'customer_facts', 'list_slots')).toBe(200);
      for (const wrong of ['cancel_appointment', 'add_tag', 'create_deal', 'send_whatsapp', 'hand_off']) expect([wrong, await save('create_task', wrong)]).toEqual([wrong, 403]);
      expect((await settings(a, 'GET', undefined, 'agent')).body.options.filter((o: { can_turn_on: boolean }) => o.can_turn_on).map((o: { name: string }) => o.name))
        .toEqual(['customer_facts', 'list_slots', 'create_task']);
      expect(await save()).toBe(200);
      // Looking up the caller, which also brings the earlier calls, needs View on contacts.
      await q('UPDATE account_roles SET access = $2 WHERE id = $1', [role, JSON.stringify({ ...access, contacts: 'none' })]);
      clearSessionCacheForTests();
      expect([await save('customer_facts'), await save('create_task')]).toEqual([403, 200]);
    } finally {
      await as('agent', null);
      clearSessionCacheForTests();
    }
  });

  it('settings: two saves of one version, also the first two at once, do not both win (ca2-e)', async () => {
    const [{ profile }] = await q<{ profile: object }>('DELETE FROM voice_agent_profiles p WHERE agent_id = $1 RETURNING to_jsonb(p) AS profile', [a.agentId]);
    try {
      const { version } = (await settings(a, 'GET')).body;
      const audited = async () => (await q("SELECT 1 FROM audit_logs WHERE account_id = $1 AND action = 'voice.actions.updated'", [a.accountId])).length;
      const before = await audited();
      const both = await Promise.all(['create_task', 'add_tag'].map((name) => settings(a, 'PUT', { actions: [name], version })));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      const [won, lost] = [both.find((r) => r.status === 200)!, both.find((r) => r.status === 409)!];
      expect(lost.body).toEqual({ error: 'changed_elsewhere', code: 'changed_elsewhere' });
      expect((await settings(a, 'GET')).body).toEqual(won.body);
      expect(await audited()).toBe(before + 1);
      expect((await settings(a, 'PUT', { actions: [], version: undefined })).body).toMatchObject({ code: 'invalid' });
      // Another list of the same agent does not get in the way; an action that left the registry counts, though no screen shows it.
      await q("UPDATE voice_agent_profiles SET capture_fields = '{city}' WHERE agent_id = $1", [a.agentId]);
      expect((await settings(a, 'GET')).body.version).toBe(won.body.version);
      await q("UPDATE voice_agent_profiles SET allowed_actions = allowed_actions || '{old_action}' WHERE agent_id = $1", [a.agentId]);
      expect((await settings(a, 'PUT', { actions: [], version: won.body.version })).status).toBe(409);
      expect((await settings(a, 'PUT', { actions: [] })).status).toBe(200);
    } finally {
      await q('DELETE FROM voice_agent_profiles WHERE agent_id = $1', [a.agentId]);
      await q('INSERT INTO voice_agent_profiles SELECT * FROM jsonb_populate_record(NULL::voice_agent_profiles, $1::jsonb)', [JSON.stringify(profile)]);
    }
  });

  it('merge moves the rows with the call; erasure, retention and a deleted call remove them', async () => {
    const [kept, gone] = [await newContact(a, ''), await newContact(a)];
    const calls = [await live(a, { contact: gone }), await live(a), await live(a)];
    for (const call of calls) expect((await act(call, 'create_task', { title: 'Call back' }, 's')).body.state).toBe('done');
    await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, kept, gone);
    // The same step still answers, now for the kept contact.
    expect((await act(calls[0], 'create_task', { title: 'Call back' }, 's')).body).toMatchObject({ state: 'done', replayed: true });
    await q("UPDATE voice_calls SET started_at = now() - interval '91 days', answered_at = now() - interval '91 days', ended_at = now() - interval '91 days', status = 'completed' WHERE id = $1", [calls[1].callId]);
    await sweepVoiceData(a.accountId);
    await runContactErasure(a.accountId, { contactId: kept, requestedBy: a.users.admin.userId }, randomUUID());
    expect([await runs(calls[0]), await runs(calls[1]), (await runs(calls[2])).length]).toEqual([[], [], 1]);
    await q('DELETE FROM voice_calls WHERE id = $1', [calls[2].callId]);
    expect(await runs(calls[2])).toEqual([]);
  });
});
