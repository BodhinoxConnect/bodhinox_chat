// ca2-a on PostgreSQL through the real roles, with only the AI provider replaced: which calls are read, what is written and what
// waits, once-only runs and charges, staff decisions, tenancy, and that every row goes with the call or its words.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/ai/config', async (original) => ({
  ...await original<typeof import('@/lib/ai/config')>(),
  loadAiConfig: async () => ({ provider: 'openai', model: 'gpt-test', apiKey: 'test', keySource: 'platform' }),
}));

import { GET as callCapture } from '@/app/api/voice/calls/[id]/capture/route';
import { GET as waitingRoute } from '@/app/api/voice/captures/route';
import { POST as decideRoute } from '@/app/api/voice/captures/[id]/route';
import { GET as settingsRead, PUT as settingsSave } from '@/app/api/voice/agents/[id]/capture/route';
import { setAiTransportForTests } from '@/lib/ai/generate';
import { aiRequestTimeoutMs } from '@/lib/ai/defaults';
import { AiError } from '@/lib/ai/types';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { listNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, FIXTURE_ORIGIN, signedRequest, type FixtureRole } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { answered, finish, grantCall, postVoice, q, resetVoice, setUpVoice, turn, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { TOKEN_GRACE_SECONDS } from './call-tokens';
import { queuePostcallTx } from './postcall-queue';
import { runVoicePostcall } from './postcall';
import { sweepVoiceData } from './retention';
import { settingsVersion } from './settings-version';

const heard = (field: string, value: string, change: object = {}) => ({ field, value, confidence: 0.95, turns: [0], quote: 'I live in Pune', ...change });
/** Turn 0 is the caller's, turn 1 the agent's, and so on. */
const TALK = ['Hello, I am Ravi Kumar and I live in Pune', 'Your name is Ravi Kumar, is that right?', 'Yes, correct', 'You live in Pune, right?', 'Yes', 'Thank you'];
const NAME = heard('name', 'Ravi Kumar', { quote: 'I am Ravi Kumar' });

describe.skipIf(!fixtureDatabaseUrls())('captured fields on PostgreSQL (ca2-a)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  let answer: unknown, asked: string[];

  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voicecapture' });
    a = await setUpVoice(pair.a); b = await setUpVoice(pair.b);
    await ensureFixtureAuthEnv();
  }, 60_000);
  afterAll(async () => { setAiTransportForTests(null); await cleanupTenants([a.accountId, b.accountId]); await closeFixture(); await disconnectDatabases(); });
  beforeEach(async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true'); vi.stubEnv('VOICE_CAPTURE_ENABLED', 'true'); vi.stubEnv('AI_ENABLED', 'true'); vi.stubEnv('VOICE_INTERNAL_SECRET', VOICE_TEST_SECRET);
    await resetVoice([a, b]);
    const ids = [[a.accountId, b.accountId]];
    await q("DELETE FROM jobs WHERE type = 'voice.postcall'");
    await q("DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[]) AND action LIKE 'voice.%'", ids);
    await q('DELETE FROM ai_usage_log WHERE account_id = ANY($1::uuid[])', ids);
    await q('DELETE FROM usage_events WHERE account_id = ANY($1::uuid[])', ids);
    await settings(a, ['name', 'email', 'city'], true);
    asked = [];
    answer = { summary: 'Caller asked about prices.', outcome: 'interested', sentiment: 'positive', callback_at: null, fields: [] };
    setAiTransportForTests({ chat: async ({ messages }: { messages: { content: string }[] }) => {
      asked.push(messages[0].content);
      return { text: JSON.stringify(answer), usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } };
    } } as never);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const settings = (t: VoiceTenant, fields: string[], auto: boolean) => q(
    'UPDATE voice_agent_profiles SET capture_fields = $2, capture_auto_write = $3 WHERE account_id = $1', [t.accountId, fields, auto]);
  const says = (...fields: object[]) => { answer = { ...(answer as object), fields }; };
  async function contact(t: VoiceTenant, values: { name?: string; city?: string; phone?: string } = {}): Promise<string> {
    return (await q<{ id: string }>('INSERT INTO contacts(account_id, user_id, phone, name, city) VALUES($1, $2, $3, $4, $5) RETURNING id::text',
      [t.accountId, t.users.owner.userId, values.phone ?? `9199${Math.floor(Math.random() * 1e8).toString().padStart(8, '0')}`, values.name ?? null, values.city ?? null]))[0].id;
  }
  async function call(t: VoiceTenant, contactId: string | null, o: { talk?: string[]; confirmed?: boolean; daysAgo?: number } = {}): Promise<string> {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, agent_id, line_id, contact_id, livekit_call_id, max_call_seconds,
        started_at, answered_at, ended_at, provider_confirmed_at)
      VALUES($1, 'pstn', 'inbound', 'completed', $2, $3, $4, $5, 300, now() - make_interval(days => $6), now() - make_interval(days => $6), now() - make_interval(days => $6),
        CASE WHEN $7::boolean THEN now() END) RETURNING id::text`,
    [t.accountId, t.agentId, t.lineId, contactId, randomUUID(), o.daysAgo ?? 0, o.confirmed ?? true]);
    for (const [seq, content] of (o.talk ?? TALK).entries())
      await q('INSERT INTO voice_call_turns(account_id, call_id, seq, speaker, content) VALUES($1, $2, $3, $4, $5)', [t.accountId, id, seq, seq % 2 ? 'agent' : 'caller', content]);
    return id;
  }
  const person = async (id: string) => (await q<{ name: string | null; city: string | null; phone: string }>('SELECT name, city, phone FROM contacts WHERE id = $1', [id]))[0];
  const fields = (callId: string) => q<{ id: string; field: string; proposed_value: string; state: string; reason: string | null; old_value: string | null }>(
    'SELECT id::text, field, proposed_value, state, reason, old_value FROM voice_captured_fields WHERE call_id = $1 ORDER BY field', [callId]);
  const count = async (table: string, callId: string) => Number((await q<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE call_id = $1`, [callId]))[0].n);
  const jobs = (callId: string) => q<{ status: string; payload: object; tenant_id: string }>(
    "SELECT status, payload, tenant_id::text FROM jobs WHERE type = 'voice.postcall' AND payload->>'callId' = $1", [callId]);
  const audits = (t: VoiceTenant) => q<{ action: string; metadata: object }>(
    "SELECT action, metadata FROM audit_logs WHERE account_id = $1 AND action LIKE 'voice.field.%' ORDER BY created_at", [t.accountId]);
  const run = (t: VoiceTenant, callId: string) => runVoicePostcall(t.accountId, callId);

  async function http(handler: unknown, t: VoiceTenant, id: string, method = 'GET', body?: unknown, role: FixtureRole = 'admin', query = '') {
    const request = await signedRequest(t.users[role], method, `${FIXTURE_ORIGIN}/api/voice/x${query}`, body);
    const response = await callRoute(handler as Parameters<typeof callRoute>[0], request, { id });
    // Any reply shape: the tests assert the fields.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: await response.json() as any };
  }
  const decide = (t: VoiceTenant, id: string, body: unknown, role?: FixtureRole) => http(decideRoute, t, id, 'POST', body, role);

  describe('what is written', () => {
    it('fills empty fields when automatic writing is on, with one audit row each and no value in it', async () => {
      const c = await contact(a), id = await call(a, c);
      says(NAME, heard('city', 'Pune'));
      expect(await run(a, id)).toBe('stored');
      expect(await person(c)).toMatchObject({ name: 'Ravi Kumar', city: 'Pune' });
      expect((await fields(id)).map((f) => [f.field, f.state, f.reason])).toEqual([['city', 'written', null], ['name', 'written', null]]);
      const rows = await audits(a);
      expect(rows.map((r) => r.action)).toEqual(['voice.field.written', 'voice.field.written']);
      expect(JSON.stringify(rows)).not.toMatch(/Ravi|Pune/);
    });
    it('writes nothing while it is off, the default: every value waits', async () => {
      expect((await q("SELECT column_default FROM information_schema.columns WHERE table_name = 'voice_agent_profiles' AND column_name = 'capture_auto_write'"))[0])
        .toEqual({ column_default: 'false' });
      await settings(a, ['name', 'city'], false);
      const c = await contact(a), id = await call(a, c);
      says(NAME, heard('city', 'Pune'));
      await run(a, id);
      expect(await person(c)).toMatchObject({ name: null, city: null });
      expect((await fields(id)).map((f) => [f.state, f.reason])).toEqual([['proposed', 'auto_off'], ['proposed', 'auto_off']]);
      expect(await audits(a)).toEqual([]);
    });
    it('never replaces another value, and stores nothing for the same one', async () => {
      const c = await contact(a, { name: 'Suresh', city: 'pune' }), id = await call(a, c);
      says(NAME, heard('city', 'Pune'));
      await run(a, id);
      expect(await person(c)).toMatchObject({ name: 'Suresh', city: 'pune' });
      expect(await fields(id)).toMatchObject([{ field: 'name', state: 'proposed', reason: 'different', old_value: 'Suresh' }]);
    });
    it('0.79 waits, 0.8 is written; a name without a read-back waits', async () => {
      const low = await contact(a), sure = await contact(a), unread = await contact(a);
      const first = await call(a, low), second = await call(a, sure), third = await call(a, unread, { talk: [TALK[0], 'Thank you', 'Yes'] });
      says(heard('city', 'Pune', { confidence: 0.79 }));
      await run(a, first);
      says(heard('city', 'Pune', { confidence: 0.8 }));
      await run(a, second);
      says(NAME);
      await run(a, third);
      expect([(await person(low)).city, (await person(sure)).city, (await person(unread)).name]).toEqual([null, 'Pune', null]);
      expect([(await fields(first))[0].reason, (await fields(third))[0].reason]).toEqual(['low_confidence', 'not_read_back']);
    });
    it('drops an invented quote, a quote of another turn, a field nobody asked for, the phone number and a wrong type', async () => {
      const [{ id: number }] = await q<{ id: string }>("INSERT INTO custom_fields(account_id, user_id, field_name, field_type) VALUES($1, $2, $3, 'number') RETURNING id::text",
        [a.accountId, a.users.owner.userId, `Budget ${randomUUID().slice(0, 8)}`]);
      await settings(a, ['name', 'city', `custom:${number}`], true);
      const c = await contact(a), before = await person(c), id = await call(a, c);
      says(heard('city', 'Delhi', { quote: 'I live in Delhi' }), heard('name', 'Ravi Kumar', { quote: 'I am Ravi Kumar', turns: [2] }),
        heard('company', 'Pune'), heard('phone', '919876543210'), heard(`custom:${number}`, 'many'), { nonsense: true });
      expect(await run(a, id)).toBe('stored');
      expect(await fields(id)).toEqual([]);
      expect(await person(c)).toEqual(before);
    });
    it('never stores a mask of the redaction as a value', async () => {
      const [{ id: text }] = await q<{ id: string }>("INSERT INTO custom_fields(account_id, user_id, field_name, field_type) VALUES($1, $2, $3, 'text') RETURNING id::text",
        [a.accountId, a.users.owner.userId, `PIN ${randomUUID().slice(0, 8)}`]);
      await settings(a, ['company', `custom:${text}`], false);
      const c = await contact(a), id = await call(a, c, { talk: ['My pin code is 500081 and my number is 9876543210', 'Thank you'] });
      says(heard(`custom:${text}`, '[code]', { quote: 'My pin code is [code]' }), heard('company', '[PHONE]', { quote: 'my number is [phone]' }));
      expect(await run(a, id)).toBe('stored');
      expect(await fields(id)).toEqual([]);
    });
    it('the provider never sees a phone number said in words, and its mask is no value', async () => {
      await settings(a, ['name', 'company'], true);
      const c = await contact(a), id = await call(a, c, { talk: ['मेरा नंबर नौ आठ सात छह पाँच चार तीन दो एक शून्य है', 'Thank you', 'Or nine double eight seven six five four three two one'] });
      says(heard('company', '[phone]', { quote: 'मेरा नंबर [phone] है' }));
      expect(await run(a, id)).toBe('stored');
      expect(asked[0]).toContain('मेरा नंबर [phone] है');
      expect(asked[0]).toContain('Or [phone]');
      expect(asked[0]).not.toMatch(/नौ|शून्य|nine|double/);
      expect(await fields(id)).toEqual([]);
    });
    it('only an exact "danger": false lets a later call remember the summary; anything else still stores it, without a reason or a log line', async () => {
      const logged: string[] = [];
      const spies = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args) => { logged.push(JSON.stringify(args)); }));
      const c = await contact(a), found: unknown[] = [];
      const row = async (id: string) => (await q<{ remember: boolean; summary: string }>('SELECT * FROM voice_call_summaries WHERE call_id = $1', [id]))[0];
      for (const danger of [false, true, undefined, null, 'false', 0, 'no']) {
        const id = await call(a, c);
        answer = { ...(answer as object), danger };
        expect(await run(a, id)).toBe('stored');
        const stored = await row(id);
        found.push(stored.remember);
        expect(stored.summary).toBe('Caller asked about prices.');
        expect(Object.keys(stored).sort()).toEqual(['account_id', 'call_id', 'callback_at', 'created_at', 'id', 'outcome', 'remember', 'sentiment', 'summary']);
        const { body } = await http(callCapture, a, id);
        expect(body.summary.summary).toBe('Caller asked about prices.');
        expect(JSON.stringify(body)).not.toMatch(/remember|danger/);
      }
      for (const spy of spies) spy.mockRestore();
      expect(found).toEqual([true, false, false, false, false, false, false]);
      const audit = await q("SELECT action, metadata FROM audit_logs WHERE account_id = $1 AND action LIKE 'voice.%'", [a.accountId]);
      expect(logged.join() + JSON.stringify(audit)).not.toMatch(/remember|danger/);
    });
    it('drops a value whose quote says nothing, and writes no value without a read-back', async () => {
      const c = await contact(a), first = await call(a, c, { talk: ['I want the price list', 'Sure', 'Yes'] });
      says(heard('city', 'Delhi', { quote: 'I' }));
      await run(a, first);
      expect(await fields(first)).toEqual([]);
      const second = await call(a, c, { talk: ['I do not live in Pune', 'I see, shall I send the prices?', 'Yes'] });
      says(heard('city', 'Pune', { quote: 'live in Pune' }));
      await run(a, second);
      expect(await fields(second)).toMatchObject([{ state: 'proposed', reason: 'not_read_back' }]);
      expect((await person(c)).city).toBeNull();
    });
    it('quotes the email itself, not a UPI address beside it, and a later spoken correction goes to staff', async () => {
      const quoted = async (callId: string) => q('SELECT proposed_value, quote, turns, state, reason FROM voice_captured_fields WHERE call_id = $1', [callId]);
      await settings(a, ['email'], false);
      const upi = await call(a, await contact(a), { talk: ['Pay ravi@okaxis, mail Ravi@Example.invalid'] });
      await run(a, upi);
      expect(await quoted(upi)).toMatchObject([{ proposed_value: 'ravi@example.invalid', quote: 'Ravi@Example.invalid' }]);
      await settings(a, ['email'], true);
      const talk = ['Mail rabi@example.invalid', 'ok', 'Sorry, it is ravi at example dot invalid', 'rabi@example.invalid, right?', 'yes'];
      const missed = await call(a, await contact(a), { talk });
      await run(a, missed);
      expect(await quoted(missed)).toMatchObject([{ proposed_value: 'rabi@example.invalid', state: 'proposed', reason: 'low_confidence' }]);
      const corrected = await call(a, await contact(a), { talk });
      says(heard('email', 'ravi@example.invalid', { quote: 'ravi at example dot invalid', turns: [2] }));
      await run(a, corrected);
      expect(await quoted(corrected)).toMatchObject([{ proposed_value: 'ravi@example.invalid', turns: [2], state: 'proposed', reason: 'low_confidence' }]);
    });
    it('takes an email from the words themselves, and the provider never sees it', async () => {
      const c = await contact(a), id = await call(a, c, { talk: ['Mail me at ravi@example.invalid please', 'ravi@example.invalid, right?', 'yes'] });
      await run(a, id);
      expect(asked[0]).not.toContain('ravi@example');
      expect(await fields(id)).toMatchObject([{ field: 'email', proposed_value: 'ravi@example.invalid', state: 'written' }]);
    });
  });

  describe('which calls are read, and once', () => {
    it('a second run stops before the model, writes nothing and charges nothing', async () => {
      const c = await contact(a), id = await call(a, c);
      says(NAME);
      expect(await run(a, id)).toBe('stored');
      const charged = await q("SELECT metric, quantity FROM usage_events WHERE account_id = $1 ORDER BY metric", [a.accountId]);
      expect(charged.length).toBeGreaterThan(0);
      expect(await run(a, id)).toBe('already_done');
      // As after a crash before the result was stored: the model is asked again, and nothing is charged again.
      await q('DELETE FROM voice_call_summaries WHERE call_id = $1', [id]); await q('DELETE FROM voice_captured_fields WHERE call_id = $1', [id]);
      expect(await run(a, id)).toBe('stored');
      expect(asked).toHaveLength(2);
      expect(await q("SELECT metric, quantity FROM usage_events WHERE account_id = $1 ORDER BY metric", [a.accountId])).toEqual(charged);
      expect(await q('SELECT 1 FROM ai_usage_log WHERE account_id = $1', [a.accountId])).toHaveLength(1);
    });
    it('two runs at the same time store one result', async () => {
      const c = await contact(a), id = await call(a, c);
      says(NAME);
      expect((await Promise.all([run(a, id), run(a, id)])).sort()).toEqual(['already_done', 'stored']);
      expect(await audits(a)).toHaveLength(1);
    });
    it('a provider failure or a useless answer is tried again, and neither logs nor errors hold words of the call', async () => {
      const logged: string[] = [];
      const spies = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args) => { logged.push(JSON.stringify(args)); }));
      const c = await contact(a), id = await call(a, c);
      setAiTransportForTests({ chat: async () => { throw new Error('refused: I am Ravi Kumar'); } } as never);
      await expect(run(a, id)).rejects.toThrow(/^voice_postcall_provider_error$/);
      setAiTransportForTests({ chat: async () => ({ text: 'Ravi Kumar lives in Pune', usage: null }) } as never);
      await expect(run(a, id)).rejects.toThrow(/^voice_postcall_invalid_output$/);
      for (const spy of spies) spy.mockRestore();
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.join()).not.toMatch(/Ravi|Pune/);
      expect(await count('voice_call_summaries', id)).toBe(0);
    });
    it('stores nothing from a part of a call: a turn that arrives while the model reads means another run', async () => {
      const c = await contact(a), id = await call(a, c);
      let late = true;
      setAiTransportForTests({ chat: async () => {
        if (late) await q("INSERT INTO voice_call_turns(account_id, call_id, seq, speaker, content) VALUES($1, $2, 6, 'caller', 'One more thing')", [a.accountId, id]);
        late = false;
        return { text: JSON.stringify(answer), usage: null };
      } } as never);
      says(NAME);
      await expect(run(a, id)).rejects.toThrow(/^voice_postcall_turns_changed$/);
      expect([await count('voice_call_summaries', id), await fields(id), (await person(c)).name]).toEqual([0, [], null]);
      expect(await run(a, id)).toBe('stored');
    });
    it('a call that keeps timing out holds nothing back, and its last failure is a failed job', async () => {
      await q("UPDATE account_entitlement_overrides SET limits = '{\"ai_messages\":100,\"ai_tokens_monthly\":1000000}' WHERE account_id = $1", [a.accountId]);
      try {
        const id = await call(a, await contact(a)), limits: unknown[] = [];
        await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => queuePostcallTx(tx, a.accountId, id), getWorkerPrisma());
        setAiTransportForTests({ chat: async ({ timeoutMs }: { timeoutMs: number }) => {
          limits.push(timeoutMs);
          throw new AiError('slow', { code: 'timeout', status: 504 });
        } } as never);
        for (const n of [1, 2, 3]) {
          await q("UPDATE jobs SET attempts = $2 WHERE payload->>'callId' = $1", [id, n]);
          await expect(run(a, id)).rejects.toThrow('voice_postcall_provider_error');
        }
        expect(limits).toEqual([1, 2, 3].map(() => aiRequestTimeoutMs()));
        const events = await q<{ metric: string; state: string }>('SELECT metric, state FROM usage_events WHERE account_id = $1', [a.accountId]);
        expect(events.length).toBeGreaterThan(0);
        expect(events.filter((e) => e.state === 'reserved' || (e.metric === 'ai_credit_quarters' && e.state === 'settled'))).toEqual([]);
      } finally {
        await q("UPDATE account_entitlement_overrides SET limits = '{}' WHERE account_id = $1", [a.accountId]);
      }
    });
    it('leaves an unconfirmed call alone, queues it once when it is confirmed, and never on another workspace', async () => {
      const c = await contact(a), id = await call(a, c, { confirmed: false });
      const queue = (t: VoiceTenant) => withTenant({ accountId: t.accountId, role: 'owner' }, (tx) => queuePostcallTx(tx, t.accountId, id), getWorkerPrisma());
      says(NAME);
      await queue(a);
      expect(await jobs(id)).toEqual([]);
      expect(await run(a, id)).toBe('skipped');
      expect(asked).toEqual([]);
      await q('UPDATE voice_calls SET provider_confirmed_at = now() WHERE id = $1', [id]);
      await queue(b);
      expect(await jobs(id)).toEqual([]);
      await queue(a); await queue(a);
      expect(await jobs(id)).toEqual([{ status: 'pending', payload: { callId: id }, tenant_id: a.accountId }]);
      expect(await run(b, id)).toBe('skipped');
      expect(await run(a, id)).toBe('stored');
      await q("UPDATE jobs SET status = 'done' WHERE payload->>'callId' = $1", [id]);
      await queue(a);
      expect((await jobs(id))[0].status).toBe('done');
    });
    it('the end of a call queues it, but not while a switch is off', async () => {
      const ended = async (off?: string) => {
        const live = await grantCall(a);
        await postVoice('turns', { turns: [turn(0)], events: [answered()] }, live.token);
        // Proof that came during the call.
        await q('UPDATE voice_calls SET provider_confirmed_at = now() WHERE id = $1', [live.callId]);
        if (off) vi.stubEnv(off, 'false');
        expect((await postVoice('finish', finish({ last_seq: 0 }), live.token)).status).toBe(200);
        return live.callId;
      };
      const done = await ended();
      expect(await jobs(done)).toHaveLength(1);
      // Not before the last moment at which the voice service may still send turns.
      const [{ wait }] = await q<{ wait: number }>(`SELECT EXTRACT(EPOCH FROM j.run_at - t.finished_at)::float8 AS wait FROM jobs j
        JOIN voice_call_tokens t ON t.call_id = $1::uuid WHERE j.payload->>'callId' = $1::text`, [done]);
      expect(wait).toBeGreaterThan(TOKEN_GRACE_SECONDS + 30);
      for (const name of ['VOICE_CAPTURE_ENABLED', 'AI_ENABLED']) {
        const id = await ended(name);
        expect(await jobs(id)).toEqual([]);
        expect(await run(a, id)).toBe('off');
        vi.stubEnv(name, 'true');
      }
      expect(asked).toEqual([]);
    });
  });

  describe('decisions of staff', () => {
    const proposal = async (values: { name?: string } = { name: 'Suresh' }) => {
      const c = await contact(a, values), callId = await call(a, c);
      await settings(a, ['name'], false);
      says(NAME);
      await run(a, callId);
      return { c, callId, id: (await fields(callId))[0].id };
    };
    it('shows, approves and undoes through the routes', async () => {
      const { c, callId, id } = await proposal();
      const shown = await http(callCapture, a, callId);
      expect(shown.body).toMatchObject({ summary: { outcome: 'interested', sentiment: 'positive' },
        fields: [{ id, field: 'name', value: 'Ravi Kumar', current_value: 'Suresh', turns: [0], quote: 'I am Ravi Kumar', can_approve: true, can_undo: false }] });
      expect((await http(waitingRoute, a, '')).body).toMatchObject({ total: 1, items: [{ id, call_id: callId }] });
      expect((await listNeedsReview(a.users.admin.context, { kind: 'voice_field' })).items).toMatchObject([
        { id, kind: 'voice_field', reason: 'waiting_approval', can_send_again: false, call_id: callId, contact: { id: c } }]);
      expect(await decide(a, id, { action: 'approve', seen_value: 'Suresh' })).toMatchObject({ status: 200, body: { field: { state: 'approved', can_undo: true, current_value: 'Ravi Kumar' } } });
      expect((await person(c)).name).toBe('Ravi Kumar');
      expect((await http(waitingRoute, a, '')).body.total).toBe(0);
      expect(await decide(a, id, { action: 'undo' })).toMatchObject({ status: 200, body: { field: { state: 'undone', can_undo: false } } });
      expect((await person(c)).name).toBe('Suresh');
      expect(await decide(a, id, { action: 'undo' })).toMatchObject({ status: 409, body: { code: 'not_undoable' } });
      const rows = await audits(a);
      expect(rows.map((r) => r.action)).toEqual(['voice.field.approved', 'voice.field.undone']);
      expect(JSON.stringify(rows)).not.toMatch(/Ravi|Suresh/);
    });
    it('says that the caller spoke of health or danger, also without a summary, to nobody else and in no log or audit row', async () => {
      const logged: string[] = [];
      const spies = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args) => { logged.push(JSON.stringify(args)); }));
      const c = await contact(a);
      const ill = await call(a, c, { talk: ['मुझे बुख़ार है', 'Thank you'] }), well = await call(a, c), agentOnly = await call(a, c, { talk: ['Hello', 'Do you have fever?'] });
      expect((await http(callCapture, a, ill)).body).toEqual({ summary: null, fields: [], health_topic: true });
      for (const id of [well, agentOnly]) expect((await http(callCapture, a, id)).body.health_topic).toBe(false);
      // An agent sees no call without a chat, and another workspace sees none.
      for (const reply of [await http(callCapture, a, ill, 'GET', undefined, 'agent'), await http(callCapture, b, ill)]) {
        expect(reply.status).toBe(404);
        expect(reply.body).not.toHaveProperty('health_topic');
      }
      for (const spy of spies) spy.mockRestore();
      const rows = await q<{ action: string; metadata: object; resource_id: string }>("SELECT action, metadata, resource_id FROM audit_logs WHERE account_id = $1 AND action LIKE 'voice.%'", [a.accountId]);
      // One look at the line, one row, the same as for any other look; nothing was shown of the other two calls.
      expect(rows).toEqual([{ action: 'voice.capture.viewed', metadata: {}, resource_id: ill }]);
      expect(JSON.stringify(rows) + logged.join()).not.toMatch(/health|medical|sensitive|बुख/);
    });
    it('undo of an automatic write empties the field again, and is refused once the value changed', async () => {
      const c = await contact(a), id = await call(a, c);
      says(NAME, heard('city', 'Pune'));
      await run(a, id);
      const [city, name] = await fields(id);
      expect((await decide(a, city.id, { action: 'undo' })).status).toBe(200);
      await q("UPDATE contacts SET name = 'Ravi K' WHERE id = $1", [c]);
      expect(await decide(a, name.id, { action: 'undo' })).toMatchObject({ status: 409, body: { code: 'value_changed' } });
      expect(await person(c)).toMatchObject({ name: 'Ravi K', city: null });
    });
    it('approval stops when the contact changed since the member looked', async () => {
      const { c, id } = await proposal();
      await q("UPDATE contacts SET name = 'New name' WHERE id = $1", [c]);
      expect(await decide(a, id, { action: 'approve', seen_value: 'Suresh' })).toMatchObject({ status: 409, body: { code: 'value_changed' } });
      expect((await person(c)).name).toBe('New name');
      expect((await decide(a, id, { action: 'approve' })).status).toBe(400);
    });
    it('the audit row holds the address of the member, also of an agent who sees the chat', async () => {
      const { c, callId, id } = await proposal();
      await q('UPDATE voice_calls SET conversation_id = $2 WHERE id = $1', [callId, a.conversationId]);
      // The address is read only inside the Next runtime.
      vi.stubEnv('NEXT_RUNTIME', 'nodejs');
      const request = await signedRequest(a.users.agent, 'POST', `${FIXTURE_ORIGIN}/api/voice/x`, { action: 'approve', seen_value: 'Suresh' }, { headers: { 'x-real-ip': '203.0.113.9' } });
      expect((await callRoute(decideRoute as Parameters<typeof callRoute>[0], request, { id })).status).toBe(200);
      expect((await person(c)).name).toBe('Ravi Kumar');
      expect(await q("SELECT host(ip) AS ip, user_id::text FROM audit_logs WHERE account_id = $1 AND action = 'voice.field.approved'", [a.accountId]))
        .toEqual([{ ip: '203.0.113.9', user_id: a.users.agent.userId }]);
    });
    it('of two members at once, one decides', async () => {
      const { c, id } = await proposal();
      const both = await Promise.all([decide(a, id, { action: 'approve', seen_value: 'Suresh' }, 'admin'), decide(a, id, { action: 'approve', seen_value: 'Suresh' }, 'owner')]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await person(c)).name).toBe('Ravi Kumar');
      expect(await audits(a)).toHaveLength(1);
    });
    it('lists or counts what waits for one contact, only of calls the member sees, and a count is not audited (ca2-e)', async () => {
      const [first, second] = [await proposal(), await proposal()];
      const waits = async (t: VoiceTenant, query: string, role?: FixtureRole) => http(waitingRoute, t, '', 'GET', undefined, role, query);
      const views = async () => (await q("SELECT 1 FROM audit_logs WHERE account_id = $1 AND action = 'voice.capture.viewed'", [a.accountId])).length;
      const before = await views();
      for (const [query, total] of [[`?count=1&contact_id=${first.c}`, 1], ['?count=1', 2], [`?count=1&contact_id=${randomUUID()}`, 0]] as const)
        expect(await waits(a, query), query).toEqual({ status: 200, body: { total } });
      expect(await views()).toBe(before);
      const listed = (await waits(a, `?contact_id=${first.c}`)).body;
      expect([listed.total, listed.items.map((item: { id: string }) => item.id)]).toEqual([1, [first.id]]);
      expect(await views()).toBe(before + 1);
      expect((await waits(a, `?contact_id=${second.c}&page=3`)).body).toEqual({ items: [], total: 1, page: 3, page_size: 25 });
      // Another workspace, and an agent for a phone call without a chat: as if nothing waited.
      for (const [t, role] of [[b, 'admin'], [a, 'agent']] as const) {
        expect((await waits(t, `?contact_id=${first.c}`, role)).body).toMatchObject({ items: [], total: 0 });
        expect((await waits(t, `?count=1&contact_id=${first.c}`, role)).body).toEqual({ total: 0 });
      }
      expect((await waits(a, `?count=1&contact_id=${first.c}`, 'viewer')).status).toBe(403);
      for (const query of ['?contact_id=', '?contact_id=x', '?count=0', '?count=1&page=x']) expect(await waits(a, query), query).toMatchObject({ status: 400, body: { code: 'invalid' } });
    });
    it('a rejection changes no contact and is final', async () => {
      const { c, id } = await proposal();
      expect((await decide(a, id, { action: 'reject' })).body.field.state).toBe('rejected');
      expect(await decide(a, id, { action: 'approve', seen_value: 'Suresh' })).toMatchObject({ status: 409, body: { code: 'already_decided' } });
      expect((await person(c)).name).toBe('Suresh');
    });
    it('another workspace, a viewer and an agent who may not see the call get nothing', async () => {
      const { c, callId, id } = await proposal();
      expect((await http(callCapture, b, callId)).status).toBe(404);
      expect((await http(waitingRoute, b, '')).body.total).toBe(0);
      expect((await decide(b, id, { action: 'approve', seen_value: 'Suresh' })).status).toBe(404);
      expect((await decide(a, id, { action: 'approve', seen_value: 'Suresh' }, 'viewer')).status).toBe(403);
      // A call without a chat is for admins.
      expect((await decide(a, id, { action: 'approve', seen_value: 'Suresh' }, 'agent')).status).toBe(404);
      expect((await person(c)).name).toBe('Suresh');
      expect((await listNeedsReview(b.users.admin.context, { kind: 'voice_field' })).total).toBe(0);
    });
    it('refuses a decision without the CSRF token, and every route is 404 while the switch is off', async () => {
      const { callId, id } = await proposal();
      const signed = await signedRequest(a.users.admin, 'POST', `${FIXTURE_ORIGIN}/api/voice/x`, { action: 'reject' });
      const headers = new Headers(signed.headers);
      headers.delete('x-csrf-token');
      const bare = new Request(signed.url, { method: 'POST', headers, body: JSON.stringify({ action: 'reject' }) });
      expect((await callRoute(decideRoute as Parameters<typeof callRoute>[0], bare, { id })).status).toBe(403);
      vi.stubEnv('VOICE_CAPTURE_ENABLED', '');
      for (const reply of [await http(callCapture, a, callId), await http(waitingRoute, a, ''), await decide(a, id, { action: 'reject' }), await http(settingsRead, a, a.agentId)])
        expect(reply.status).toBe(404);
      expect((await listNeedsReview(a.users.admin.context)).total).toBe(0);
    });
    it('after a merge the proposal belongs to the kept contact, and an undo of the old write is refused', async () => {
      const { c, id } = await proposal();
      const kept = await contact(a, { name: 'Kept', phone: '' });
      await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, kept, c);
      expect(await decide(a, id, { action: 'approve', seen_value: 'Suresh' })).toMatchObject({ status: 409, body: { code: 'value_changed' } });
      expect(await decide(a, id, { action: 'approve', seen_value: 'Kept' })).toMatchObject({ status: 200, body: { field: { contact: { id: kept } } } });
      expect((await person(kept)).name).toBe('Ravi Kumar');
      await q("UPDATE contacts SET phone = '' WHERE id = $1", [kept]);
      const last = await contact(a);
      await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, last, kept);
      expect(await decide(a, id, { action: 'undo' })).toMatchObject({ status: 409, body: { code: 'value_changed' } });
    });
  });

  it('settings: an admin saves them, an agent reads them, and a foreign field or agent is refused', async () => {
    let { version } = (await http(settingsRead, a, a.agentId)).body;
    const saved = (await http(settingsSave, a, a.agentId, 'PUT', { fields: ['city'], auto_write: true, version })).body;
    version = saved.version;
    expect(saved).toMatchObject({ capture: { fields: ['city'], auto_write: true }, can_edit: true });
    expect((await http(settingsRead, a, a.agentId, 'GET', undefined, 'agent')).body).toMatchObject({ capture: { fields: ['city'] }, can_edit: false, version });
    expect((await http(settingsSave, a, a.agentId, 'PUT', { fields: [], auto_write: true, version }, 'agent')).status).toBe(403);
    for (const field of ['phone', `custom:${randomUUID()}`])
      expect(await http(settingsSave, a, a.agentId, 'PUT', { fields: [field], auto_write: false, version })).toMatchObject({ status: 400, body: { code: 'invalid_field' } });
    expect((await http(settingsSave, a, b.agentId, 'PUT', { fields: [], auto_write: false, version })).status).toBe(404);
    expect(await http(settingsSave, a, a.agentId, 'PUT', { fields: [], auto_write: false })).toMatchObject({ status: 400, body: { code: 'invalid' } });
  });

  it('settings: two saves of one version, also the first two at once, do not both win (ca2-e)', async () => {
    const [{ profile }] = await q<{ profile: object }>('DELETE FROM voice_agent_profiles p WHERE agent_id = $1 RETURNING to_jsonb(p) AS profile', [a.agentId]);
    try {
      const save = (body: object) => http(settingsSave, a, a.agentId, 'PUT', { fields: [], auto_write: false, ...body });
      const { version } = (await http(settingsRead, a, a.agentId)).body;
      // No row is the defaults of the columns.
      expect(version).toBe(settingsVersion([[], false]));
      const both = await Promise.all([save({ fields: ['city'], version }), save({ fields: ['name'], version })]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      const won = both.find((r) => r.status === 200)!;
      expect(both.find((r) => r.status === 409)!.body).toEqual({ error: 'changed_elsewhere', code: 'changed_elsewhere' });
      expect((await http(settingsRead, a, a.agentId)).body).toEqual(won.body);
      expect(await q("SELECT 1 FROM audit_logs WHERE account_id = $1 AND action = 'voice.capture.updated'", [a.accountId])).toHaveLength(1);
      // Saving the actions of the same agent does not get in the way.
      await q("UPDATE voice_agent_profiles SET allowed_actions = '{create_task}' WHERE agent_id = $1", [a.agentId]);
      const next = await save({ fields: ['city'], auto_write: true, version: won.body.version });
      expect(next.status).toBe(200);
      // The switch counts too, and a deleted custom field that no screen shows.
      await q('UPDATE voice_agent_profiles SET capture_auto_write = false WHERE agent_id = $1', [a.agentId]);
      expect((await save({ version: next.body.version })).status).toBe(409);
      await q('UPDATE voice_agent_profiles SET capture_auto_write = true, capture_fields = capture_fields || $2::text WHERE agent_id = $1', [a.agentId, `custom:${randomUUID()}`]);
      const hidden = (await http(settingsRead, a, a.agentId)).body;
      expect(hidden.capture).toEqual(next.body.capture);
      expect([(await save({ version: next.body.version })).status, (await save({ version: hidden.version })).status]).toEqual([409, 200]);
    } finally {
      await q('DELETE FROM voice_agent_profiles WHERE agent_id = $1', [a.agentId]);
      await q('INSERT INTO voice_agent_profiles SELECT * FROM jsonb_populate_record(NULL::voice_agent_profiles, $1::jsonb)', [JSON.stringify(profile)]);
    }
  });

  it('erasure and retention remove summary and fields, of that call only', async () => {
    const erased = await contact(a), kept = await contact(a);
    says(NAME);
    const [one, old, stays] = [await call(a, erased), await call(a, kept, { daysAgo: 91 }), await call(a, kept)];
    for (const id of [one, old, stays]) expect(await run(a, id)).toBe('stored');
    await q("UPDATE contacts SET name = 'Other' WHERE id = $1", [kept]);
    const rows = async (id: string) => [await count('voice_call_summaries', id), await count('voice_captured_fields', id)];
    expect([await rows(one), await rows(old)]).toEqual([[1, 1], [1, 1]]);
    await sweepVoiceData(a.accountId);
    expect([await rows(old), await count('voice_call_turns', old)]).toEqual([[0, 0], 0]);
    await runContactErasure(a.accountId, { contactId: erased, requestedBy: a.users.admin.userId }, randomUUID());
    expect([await rows(one), (await rows(stays))[0]]).toEqual([[0, 0], 1]);
  });
});
