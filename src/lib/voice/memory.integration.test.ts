// ca2-c on PostgreSQL, through the signed `session` route and the real roles: whose earlier calls an agent remembers, who gets none,
// that merge, erasure and retention count, what the agent is told to ask for, and the workspace's date.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls } from '@/test/tenancy/fixtures';
import { claimedCall, grantCall, postVoice, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { sweepVoiceData } from './retention';

describe.skipIf(!fixtureDatabaseUrls())('what the agent remembers, on PostgreSQL (ca2-c)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  let logged: string;

  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voicememory' });
    a = await setUpVoice(pair.a); b = await setUpVoice(pair.b);
  }, 60_000);
  afterAll(async () => { await cleanupTenants([a.accountId, b.accountId]); await closeFixture(); await disconnectDatabases(); });
  beforeEach(async () => {
    for (const name of ['VOICE_AGENT_ENABLED', 'VOICE_ACTIONS_ENABLED', 'VOICE_CAPTURE_ENABLED', 'AI_ENABLED']) vi.stubEnv(name, 'true');
    vi.stubEnv('VOICE_INTERNAL_SECRET', VOICE_TEST_SECRET); vi.stubEnv('VOICE_INTERNAL_SECRET_NEXT', '');
    vi.stubEnv('VOICE_MAX_LIVE_CALLS', '500'); vi.stubEnv('VOICE_MAX_LIVE_CALLS_PER_WORKSPACE', '500');
    logged = '';
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged += JSON.stringify(args); });
    await resetVoice([a, b]);
    for (const t of [a, b]) await allow(t, ['customer_facts', 'create_task']);
  });
  afterEach(() => {
    // Not one summary, and no read that failed.
    expect(logged).not.toMatch(/Asked for|voice_memory/);
    vi.restoreAllMocks(); vi.unstubAllEnvs();
  });

  const allow = (t: VoiceTenant, actions: string[]) => q('UPDATE voice_agent_profiles SET allowed_actions = $2 WHERE account_id = $1', [t.accountId, actions]);
  const contact = async (t: VoiceTenant, phone = `9199${Math.floor(Math.random() * 1e8).toString().padStart(8, '0')}`) => (await q<{ id: string }>(
    'INSERT INTO contacts(account_id, user_id, phone) VALUES($1, $2, $3) RETURNING id::text', [t.accountId, t.users.owner.userId, phone]))[0].id;
  /** An ended call with its summary. */
  async function past(t: VoiceTenant, contactId: string | null, summary: string, o: { daysAgo?: number; channel?: string; confirmed?: boolean; outcome?: string } = {}): Promise<string> {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, agent_id, contact_id, livekit_call_id, max_call_seconds, started_at, answered_at, ended_at, provider_confirmed_at)
      SELECT $1, $2, 'inbound', 'completed', $3, $4, $5, 300, at, at, at, CASE WHEN $7::boolean THEN at END FROM (SELECT now() - make_interval(days => $6) AS at) x RETURNING id::text`,
    [t.accountId, o.channel ?? 'pstn', t.agentId, contactId, randomUUID(), o.daysAgo ?? 1, o.confirmed ?? true]);
    await q("INSERT INTO voice_call_summaries(account_id, call_id, summary, outcome, sentiment) VALUES($1, $2, $3, $4, 'neutral')", [t.accountId, id, summary, o.outcome ?? 'answered']);
    return id;
  }
  /** `session` of a new call. A WhatsApp call needs no proof by the phone company. */
  async function session(t: VoiceTenant, contactId: string | null, channel = 'whatsapp') {
    const { callId, claim } = await claimedCall(t, channel);
    if (contactId) await q('UPDATE voice_calls SET contact_id = $2 WHERE id = $1', [callId, contactId]);
    const { body: { token } } = await postVoice('claim', { claim, service_version: 'test-1' });
    const { status, body } = await postVoice('session', {}, token);
    expect(status).toBe(200);
    return body;
  }
  const summaries = async (...args: Parameters<typeof session>): Promise<string[] | null> =>
    (await session(...args)).memory?.earlier_calls.map((call: { summary: string }) => call.summary) ?? null;

  it('the newest two calls of this contact, masked, and of nobody else', async () => {
    const c = await contact(a);
    await past(a, c, 'Asked for one.', { daysAgo: 9 });
    await past(a, c, 'Asked for two, call ९८७६५ ४३२१० back.', { daysAgo: 5, outcome: 'callback' });
    const newest = await past(a, c, 'Asked for three.', { daysAgo: 2, channel: 'whatsapp', confirmed: false });
    await past(a, await contact(a), 'Asked for a stranger.');
    await past(a, null, 'Asked for nobody.');
    await past(b, b.contactId, 'Asked for another workspace.');
    const { memory } = await session(a, c);
    const [{ day }] = await q<{ day: string }>("SELECT to_char(started_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day FROM voice_calls WHERE id = $1", [newest]);
    expect(memory).toEqual({ earlier_calls: [{ date: day, outcome: 'answered', summary: 'Asked for three.' }, { date: expect.any(String), outcome: 'callback', summary: 'Asked for two, call [phone] back.' }] });
    expect(await summaries(b, b.contactId)).toEqual(['Asked for another workspace.']);
    expect(await summaries(a, await contact(a))).toBeNull();
  });
  it('not a call the phone company never confirmed, a browser test or a wrong number', async () => {
    const c = await contact(a);
    await past(a, c, 'Asked for a fake.', { confirmed: false });
    await past(a, c, 'Asked for a test.', { channel: 'web_test' });
    await past(a, c, 'Asked for someone else.', { outcome: 'wrong_number' });
    expect(await summaries(a, c)).toBeNull();
    await past(a, c, 'Asked for prices.', { daysAgo: 30 });
    expect(await summaries(a, c)).toEqual(['Asked for prices.']);
  });
  it('not a call that must not be remembered; an old row without the mark is, unless its words name danger', async () => {
    const c = await contact(a);
    const kept = await past(a, c, 'Asked for prices.', { daysAgo: 3 });
    const held = await past(a, c, 'Asked for help at home.');
    await past(a, c, 'The caller took too many pills.', { daysAgo: 2 });
    await q('UPDATE voice_call_summaries SET remember = false WHERE call_id = $1', [held]);
    expect(await q('SELECT remember FROM voice_call_summaries WHERE call_id = $1', [kept])).toEqual([{ remember: true }]);
    // The newest two that may be read: the one with the danger words is one of them, and is then dropped.
    expect(await summaries(a, c)).toEqual(['Asked for prices.']);
  });
  it('nothing for a phone call, a browser test, an unknown caller, or an agent that may not look up the caller', async () => {
    const c = await contact(a);
    await past(a, c, 'Asked for prices.');
    expect(await summaries(a, c)).toEqual(['Asked for prices.']);
    const phone = await grantCall(a);
    await q('UPDATE voice_calls SET contact_id = $2, remote_phone = NULL WHERE id = $1', [phone.callId, c]);
    expect((await postVoice('session', {}, phone.token)).body).toMatchObject({ actions: [], memory: null });
    expect(await summaries(a, null, 'web_test')).toBeNull();
    // Not even with a contact on it.
    expect(await summaries(a, c, 'web_test')).toBeNull();
    expect(await summaries(a, null)).toBeNull();
    await allow(a, ['create_task']);
    expect(await summaries(a, c)).toBeNull();
    await allow(a, ['customer_facts']);
    vi.stubEnv('VOICE_ACTIONS_ENABLED', '');
    expect(await session(a, c)).toMatchObject({ actions: [], memory: null });
  });
  it('merge brings the calls of both; erasure and retention take them away', async () => {
    const [kept, gone] = [await contact(a, ''), await contact(a)];
    await past(a, gone, 'Asked for a merge.');
    await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, kept, gone);
    expect(await summaries(a, kept)).toEqual(['Asked for a merge.']);
    await past(a, kept, 'Asked for the past.', { daysAgo: 91 });
    expect(await summaries(a, kept)).toEqual(['Asked for a merge.', 'Asked for the past.']);
    await sweepVoiceData(a.accountId);
    expect(await summaries(a, kept)).toEqual(['Asked for a merge.']);
    await runContactErasure(a.accountId, { contactId: kept, requestedBy: a.users.admin.userId }, randomUUID());
    expect(await q('SELECT 1 FROM voice_call_summaries WHERE account_id = $1', [a.accountId])).toEqual([]);
  });
  it('a phone call too gets the goals of its agent and workspace, and the workspace\'s date; no goals with the switch off', async () => {
    const custom = async (t: VoiceTenant, name: string, type: string, options: string[] | null) => `custom:${(await q<{ id: string }>(
      'INSERT INTO custom_fields(account_id, user_id, field_name, field_type, field_options) VALUES($1, $2, $3, $4, $5::jsonb) RETURNING id::text',
      [t.accountId, t.users.owner.userId, name, type, options && JSON.stringify(options)]))[0].id}`;
    const fields = ['city', 'name', await custom(a, 'Class', 'number', null), await custom(a, 'Size', 'choice', ['S', 'M']), await custom(b, 'Secret', 'text', null)];
    await q('UPDATE voice_agent_profiles SET capture_fields = $2 WHERE account_id = $1', [a.accountId, fields]);
    // The two zones are never on the same day.
    const zones = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'];
    try {
      const { token } = await grantCall(a), days: string[] = [];
      for (const zone of zones) {
        await q('INSERT INTO workspace_inbox_settings(account_id, timezone) VALUES($1, $2) ON CONFLICT (account_id) DO UPDATE SET timezone = EXCLUDED.timezone', [a.accountId, zone]);
        const { body } = await postVoice('session', {}, token);
        expect(body.today).toBe(new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date()));
        days.push(body.today);
        expect(body.capture_goals).toEqual([
          { kind: 'name', label: 'full name', choices: null }, { kind: 'city', label: 'city', choices: null },
          { kind: 'number', label: 'Class', choices: null }, { kind: 'choice', label: 'Size', choices: ['S', 'M'] },
        ]);
      }
      expect(days[0]).not.toBe(days[1]);
      vi.stubEnv('VOICE_CAPTURE_ENABLED', '');
      expect((await postVoice('session', {}, token)).body.capture_goals).toEqual([]);
    } finally {
      await q("UPDATE voice_agent_profiles SET capture_fields = '{}' WHERE account_id = $1", [a.accountId]);
      await q('DELETE FROM workspace_inbox_settings WHERE account_id = $1', [a.accountId]);
    }
  });
});
