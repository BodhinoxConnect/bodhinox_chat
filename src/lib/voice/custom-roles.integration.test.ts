// AI calls and a member with a custom role (v3.2-a): reading a call and the voice settings follow the role's level of calls and
// its own list, which calls a member sees follows chats, and what a call told us about a contact follows contacts too. Real
// routes, session and database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { standingRole, type CustomBaseRole, type CustomRole } from '@/lib/auth/custom-roles';
import { setRouteHeader } from '@/lib/auth/route-header';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { disconnectDatabases, getAuthPrisma } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, signedRequest, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { q, setUpVoice, type VoiceTenant } from '@/test/tenancy/voice';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: true, remaining: 1, reset: Date.now() + 1000, limit: 30 }),
}));

describe.skipIf(!fixtureDatabaseUrls())('AI calls with a custom role, on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: VoiceTenant, member: FixtureUser, chatCall: string, unknownCall: string;
  const PHONE = '919812345670';

  async function give(baseRole: CustomBaseRole, access: CustomRole['access'], restricted: string[] = []) {
    const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access,restricted_permissions)
      VALUES(${a.accountId}::uuid,${`Role ${randomUUID().slice(0, 8)}`},${baseRole},${JSON.stringify(access)}::jsonb,${restricted}) RETURNING id::text AS id`;
    await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role=${standingRole({ baseRole, access })},custom_role_id=${role.id}::uuid
      WHERE account_id=${a.accountId}::uuid AND user_id=${member.userId}::uuid`;
    clearSessionCacheForTests();
  }
  async function call(file: () => Promise<object>, url: string, params = {}, method = 'GET', body?: unknown) {
    const request = await signedRequest(member, method, url, body);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute((await file() as Record<string, never>)[method], request, params);
    return { status: response.status, text: await response.text() };
  }
  const detail = (id: string, method = 'GET') => call(() => import('@/app/api/voice/calls/[id]/route'), `/api/voice/calls/${id}`, { id }, method);
  const words = (id: string) => call(() => import('@/app/api/voice/calls/[id]/transcript/route'), `/api/voice/calls/${id}/transcript`, { id });
  const audio = (id: string) => call(() => import('@/app/api/voice/calls/[id]/recording/route'), `/api/voice/calls/${id}/recording`, { id });
  const list = () => call(() => import('@/app/api/calls/route'), '/api/calls?include=voice');
  const settings = (body?: unknown) => call(() => import('@/app/api/voice/settings/route'), '/api/voice/settings', {}, body ? 'PUT' : 'GET', body);
  const names = (body?: unknown) => call(() => import('@/app/api/voice/words/route'), '/api/voice/words', {}, body ? 'PUT' : 'GET', body);
  const dnc = () => call(() => import('@/app/api/voice/dnc/route'), '/api/voice/dnc');
  const lines = () => call(() => import('@/app/api/voice/lines/route'), '/api/voice/lines');
  const profile = () => call(() => import('@/app/api/voice/agents/[id]/profile/route'), `/api/voice/agents/${a.agentId}/profile`, { id: a.agentId });
  const newCall = async (conversation: string | null) => {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id,channel,direction,status,line_id,agent_id,conversation_id,contact_id,remote_phone,livekit_call_id,max_call_seconds,answered_at,ended_at)
      VALUES($1,'pstn','inbound','completed',$2,$3,$4,$5,$6,$7,300,now(),now()) RETURNING id::text`,
    [a.accountId, a.lineId, a.agentId, conversation, conversation ? a.contactId : null, conversation ? null : PHONE, `app_${randomUUID()}`]);
    await q("INSERT INTO voice_call_turns(account_id,call_id,seq,speaker,content) VALUES($1,$2,0,'caller','private words')", [a.accountId, id]);
    return id;
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'voice-roles' });
    a = await setUpVoice(pair.a);
    member = pair.a.users.agent;
    [chatCall, unknownCall] = [await newCall(a.conversationId), await newCall(null)];
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [a.accountId]);
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [a.accountId, member.userId]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('the do-not-call list shows the numbers to an admin, and none in full without contacts', async () => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    await q("INSERT INTO voice_dnc_entries(account_id,phone_number,source,call_id) VALUES($1,$2,'voice',$3)", [a.accountId, PHONE, unknownCall]);
    await give('admin', { calls: 'admin', chats: 'admin', contacts: 'admin' });
    expect(await dnc()).toMatchObject({ status: 200, text: expect.stringContaining(PHONE) });
    await give('admin', { calls: 'admin', chats: 'admin', contacts: 'none' });
    const masked = await dnc();
    expect(masked.status).toBe(200);
    expect(JSON.parse(masked.text)).toMatchObject({ total: 1, items: [{ source: 'voice', call_id: unknownCall, phone_number: expect.any(String) }] });
    expect(masked.text.replace(/[^0-9a-z]/gi, '')).not.toContain(PHONE.slice(2));
    await q('DELETE FROM voice_dnc_entries WHERE account_id=$1', [a.accountId]);
  });

  it('gives a call and its words with Use on calls and the feature, and refuses them without', async () => {
    const access = { calls: 'agent', chats: 'agent', contacts: 'viewer' } as const;
    await give('agent', access);
    expect(JSON.parse((await detail(chatCall)).text)).toMatchObject({ id: chatCall, can_review: true, can_delete: false });
    expect(await words(chatCall)).toMatchObject({ status: 200, text: expect.stringContaining('private words') });
    expect((await audio(chatCall)).status).toBe(404); // Allowed; this call has no recording.
    expect((await list()).text).toContain(chatCall);
    expect((await detail(chatCall, 'DELETE')).status).toBe(403);

    // Taken from the role itself, or from its base role by the workspace: the call stays, its words do not.
    await give('agent', access, ['voice.review']);
    const refused = async () => {
      expect(JSON.parse((await detail(chatCall)).text)).toMatchObject({ can_review: false });
      expect([(await words(chatCall)).status, (await audio(chatCall)).status]).toEqual([403, 403]);
    };
    await refused();
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'agent','voice.review',$2)", [a.accountId, a.users.owner.userId]);
    await give('agent', access);
    await refused();

    for (const calls of ['viewer', 'none'] as const) {
      await give('agent', { ...access, calls });
      expect([(await detail(chatCall)).status, (await words(chatCall)).status, (await audio(chatCall)).status], calls).toEqual([403, 403, 403]);
      const listed = await list();
      expect([listed.status, listed.text.includes(chatCall)], calls).toEqual([calls === 'none' ? 403 : 200, false]);
    }
  });

  it('shows the calls of the chats the role may see, whatever its level of calls, and masks their numbers', async () => {
    const hidden = async (id: string) => {
      expect([(await detail(id)).status, (await words(id)).status, (await audio(id)).status, (await detail(id, 'DELETE')).status]).toEqual([404, 404, 404, 404]);
      expect((await list()).text).not.toContain(id);
      expect(await q('SELECT 1 FROM voice_calls WHERE id=$1', [id])).toHaveLength(1);
    };
    await give('admin', { calls: 'admin', chats: 'none', contacts: 'none' });
    for (const id of [chatCall, unknownCall]) await hidden(id);
    // A call without a chat is for those who see every chat.
    await give('admin', { calls: 'admin', chats: 'agent', contacts: 'viewer' });
    expect((await words(chatCall)).status).toBe(200);
    await hidden(unknownCall);
    await give('admin', { calls: 'admin', chats: 'admin', contacts: 'admin' });
    expect(await detail(unknownCall)).toMatchObject({ status: 200, text: expect.stringContaining(PHONE) });
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a.accountId, member.userId]);
    clearSessionCacheForTests();
    for (const answer of [await detail(unknownCall), await list()]) {
      expect(answer.text).toContain(unknownCall);
      expect(answer.text).not.toContain(PHONE);
    }
    const extra = await newCall(a.conversationId);
    expect((await detail(extra, 'DELETE')).status).toBe(200);
  });

  it('the weekly check sheet follows the level of calls, the feature and the chats of the role (ca3-f)', async () => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    const sheetCall = await newCall(a.conversationId);
    await q("UPDATE voice_calls SET started_at=now()-interval '7 days', provider_confirmed_at=now() WHERE id=$1", [sheetCall]);
    const sheet = () => call(() => import('@/app/api/voice/checks/route'), '/api/voice/checks');
    const save = () => call(() => import('@/app/api/voice/checks/[id]/route'), `/api/voice/checks/${sheetCall}`, { id: sheetCall }, 'PUT',
      { opening_ok: true, task: 'done', asked: 0, captured: 0, written: 0, written_right: 0, opt_out: 'none' });
    const access = { calls: 'agent', chats: 'agent', contacts: 'none' } as const;
    await give('agent', { ...access, chats: 'none' });
    expect(JSON.parse((await sheet()).text)).toMatchObject({ calls: [] });
    expect((await save()).status).toBe(404);
    for (const role of [[{ ...access, calls: 'viewer' }, []], [{ ...access, calls: 'none' }, []], [access, ['voice.review']]] as const) {
      await give('agent', role[0], [...role[1]]);
      expect([(await sheet()).status, (await save()).status], JSON.stringify(role)).toEqual([403, 403]);
    }
    expect(await q('SELECT 1 FROM voice_call_checks WHERE account_id=$1', [a.accountId])).toEqual([]);
    await give('agent', access);
    expect((await sheet()).text).toContain(sheetCall);
    expect((await save()).status).toBe(200);
    await q('DELETE FROM voice_calls WHERE id=$1', [sheetCall]);
  });

  it('puts no number on the do-not-call list from a call the role may not see, by itself or with a complaint (ca3-d1)', async () => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    const listed = (call_id: string) => call(() => import('@/app/api/voice/dnc/route'), '/api/voice/dnc', {}, 'POST', { call_id });
    const complain = (call_id: string) => call(() => import('@/app/api/voice/complaints/route'), '/api/voice/complaints', {}, 'POST', { kind: 'unwanted_call', source: 'caller', call_id });
    const stored = async () => (await q<{ n: number }>(`SELECT (SELECT count(*) FROM voice_dnc_entries WHERE account_id=$1)::int
      + (SELECT count(*) FROM voice_complaints WHERE account_id=$1)::int AS n`, [a.accountId]))[0].n;
    try {
      await give('admin', { calls: 'admin', chats: 'none', contacts: 'none' });
      for (const id of [chatCall, unknownCall]) for (const ask of [listed, complain]) expect(await ask(id)).toMatchObject({ status: 404 });
      await give('admin', { calls: 'admin', chats: 'agent', contacts: 'none' });
      for (const ask of [listed, complain]) expect(await ask(unknownCall)).toMatchObject({ status: 404 });
      expect(await stored()).toBe(0);
      // The same requests from a role that sees every chat.
      await give('admin', { calls: 'admin', chats: 'admin', contacts: 'admin' });
      expect([(await listed(unknownCall)).status, (await complain(unknownCall)).status, await stored()]).toEqual([200, 201, 2]);
    } finally {
      vi.stubEnv('VOICE_LINES_ENABLED', '');
      for (const table of ['voice_dnc_entries', 'voice_complaints']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [a.accountId]);
    }
  });

  it('gives the chat, the timeline and the numbers the same calls, by the level of calls and of chats (ca2-e)', async () => {
    const [{ id: phoneCall }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id,channel,direction,status,contact_id,livekit_call_id,max_call_seconds,answered_at,ended_at,provider_confirmed_at)
      VALUES($1,'pstn','inbound','completed',$2,$3,300,now(),now(),now()) RETURNING id::text`, [a.accountId, a.contactId, `app_${randomUUID()}`]);
    await q('UPDATE voice_calls SET provider_confirmed_at=now() WHERE id=$1', [chatCall]);
    const ofChat = async () => {
      const answer = await call(() => import('@/app/api/calls/route'), `/api/calls?include=voice&conversation_id=${a.conversationId}`);
      return answer.status === 200 ? [chatCall, phoneCall].map((id) => answer.text.includes(id)) : answer.status;
    };
    const onTimeline = async () => {
      const answer = await call(() => import('@/app/api/contacts/[id]/timeline/route'), `/api/contacts/${a.contactId}/timeline`, { id: a.contactId });
      const page = answer.status === 200 ? JSON.parse(answer.text) as { voice_calls?: { id: string }[] } : null;
      return page ? page.voice_calls && [chatCall, phoneCall].map((id) => page.voice_calls!.some((row) => row.id === id)) : answer.status;
    };
    const counted = async () => {
      const answer = await call(() => import('@/app/api/voice/stats/route'), '/api/voice/stats');
      return answer.status === 200 ? JSON.parse(answer.text).calls : answer.status;
    };
    const all = async () => [await ofChat(), await onTimeline(), await counted()];
    const BOTH = [true, true], OWN = [true, false], NONE = [false, false];
    const every = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM voice_calls WHERE account_id=$1 AND provider_confirmed_at IS NOT NULL", [a.accountId]))[0].n;
    await give('admin', { calls: 'admin', chats: 'admin', contacts: 'admin' });
    expect(await all()).toEqual([BOTH, BOTH, await every()]);
    // Manage on contacts or calls does not open a call without a chat: that takes every chat.
    await give('admin', { calls: 'admin', chats: 'agent', contacts: 'admin' });
    expect(await all()).toEqual([OWN, OWN, 1]);
    await give('admin', { calls: 'admin', chats: 'none', contacts: 'admin' });
    expect(await all()).toEqual([NONE, NONE, 0]);
    // View on calls, no access, and the feature taken away.
    await give('admin', { calls: 'viewer', chats: 'admin', contacts: 'admin' });
    expect(await all()).toEqual([NONE, undefined, 403]);
    await give('admin', { calls: 'none', chats: 'admin', contacts: 'admin' });
    expect(await all()).toEqual([403, undefined, 403]);
    await give('admin', { calls: 'admin', chats: 'admin', contacts: 'admin' }, ['voice.use']);
    expect(await all()).toEqual([NONE, undefined, 403]);
    await give('agent', { calls: 'agent', chats: 'agent', contacts: 'none' });
    expect(await all()).toEqual([OWN, 403, 1]);
    await q('DELETE FROM voice_calls WHERE id=$1', [phoneCall]);
  });

  describe('captured fields (ca2-a)', () => {
    const waitingList = () => call(() => import('@/app/api/voice/captures/route'), '/api/voice/captures');
    const ofCall = () => call(() => import('@/app/api/voice/calls/[id]/capture/route'), `/api/voice/calls/${chatCall}/capture`, { id: chatCall });
    const decide = (id: string, body: object) => call(() => import('@/app/api/voice/captures/[id]/route'), `/api/voice/captures/${id}`, { id }, 'POST', body);
    const review = (query = '') => call(() => import('@/app/api/needs-review/route'), `/api/needs-review${query}`);
    const stored = async () => (await q<{ city: string | null; email: string | null }>('SELECT city, email FROM contacts WHERE id=$1', [a.contactId]))[0];
    const states = async () => (await q<{ state: string }>('SELECT state FROM voice_captured_fields WHERE call_id=$1 ORDER BY field', [chatCall])).map((row) => row.state);
    const APPROVE = { action: 'approve', seen_value: 'Oldtown' }, UNDO = { action: 'undo' }, REJECT = { action: 'reject' };
    let city: string, email: string;

    /** The city waits; the email was written by the job. */
    beforeEach(async () => {
      vi.stubEnv('VOICE_CAPTURE_ENABLED', 'true');
      await q('DELETE FROM voice_captured_fields WHERE account_id=$1', [a.accountId]);
      await q('DELETE FROM voice_call_summaries WHERE account_id=$1', [a.accountId]);
      await q("UPDATE contacts SET city='Oldtown', email='heard@example.invalid' WHERE id=$1", [a.contactId]);
      await q("INSERT INTO voice_call_summaries(account_id,call_id,summary,outcome,sentiment) VALUES($1,$2,'Asked about prices.','interested','neutral')", [a.accountId, chatCall]);
      const add = async (field: string, value: string, old: string, written: boolean) => (await q<{ id: string }>(`INSERT INTO voice_captured_fields
          (account_id,call_id,field,proposed_value,old_value,confidence,turns,quote,state,reason,written_contact_id,decided_at)
        VALUES($1,$2,$3,$4,$5,0.9,'{0}','the words said',$6,$7,$8,$9) RETURNING id::text`,
      [a.accountId, chatCall, field, value, old, written ? 'written' : 'proposed', written ? null : 'different', written ? a.contactId : null, written ? new Date() : null]))[0].id;
      city = await add('city', 'Newtown', 'Oldtown', false);
      email = await add('email', 'heard@example.invalid', 'before@example.invalid', true);
    });

    it('shows them with View on contacts, and refuses every decision', async () => {
      await give('agent', { calls: 'agent', chats: 'agent', contacts: 'viewer' });
      const shown = JSON.parse((await ofCall()).text);
      expect(shown.fields).toMatchObject([
        { id: city, current_value: 'Oldtown', open: true, can_approve: false, can_undo: false, contact: { id: a.contactId } },
        { id: email, open: false, can_approve: false, can_undo: false }]);
      expect(JSON.parse((await waitingList()).text)).toMatchObject({ total: 1, items: [{ id: city, open: true, can_approve: false }] });
      expect([(await decide(city, APPROVE)).status, (await decide(city, REJECT)).status, (await decide(email, UNDO)).status]).toEqual([403, 403, 403]);
      expect(await stored()).toEqual({ city: 'Oldtown', email: 'heard@example.invalid' });
      expect(await states()).toEqual(['proposed', 'written']);
      expect(await q("SELECT 1 FROM audit_logs WHERE account_id=$1 AND action LIKE 'voice.field.%'", [a.accountId])).toEqual([]);
    });

    it('approves and undoes with Use on contacts, also for a role based on admin', async () => {
      for (const [base, access] of [['agent', { calls: 'agent', chats: 'agent', contacts: 'agent' }], ['admin', { calls: 'agent', chats: 'admin', contacts: 'admin' }]] as const) {
        await q("UPDATE contacts SET city='Oldtown' WHERE id=$1", [a.contactId]);
        await q("UPDATE voice_captured_fields SET state='proposed', old_value='Oldtown', written_contact_id=NULL, decided_by=NULL, decided_at=NULL WHERE id=$1", [city]);
        await give(base, access);
        expect(JSON.parse((await waitingList()).text).items, base).toMatchObject([{ id: city, can_approve: true }]);
        const approved = await decide(city, APPROVE);
        expect([approved.status, JSON.parse(approved.text).field], base).toMatchObject([200, { state: 'approved', current_value: 'Newtown', can_undo: true }]);
        expect((await stored()).city, base).toBe('Newtown');
        expect((await decide(city, UNDO)).status, base).toBe(200);
        expect((await stored()).city, base).toBe('Oldtown');
      }
      expect((await decide(email, UNDO)).status).toBe(200);
      expect((await stored()).email).toBe('before@example.invalid');
    });

    it('gives nothing about the contact without contacts', async () => {
      await give('admin', { calls: 'admin', chats: 'admin', contacts: 'none' });
      const shown = await ofCall();
      expect(shown.status).toBe(200);
      expect(JSON.parse(shown.text)).toEqual({ summary: expect.objectContaining({ outcome: 'interested' }), fields: null, health_topic: false });
      const answers = [await waitingList(), await decide(city, APPROVE), await decide(email, UNDO), await decide(city, REJECT)];
      expect(answers.map((answer) => answer.status)).toEqual([403, 403, 403, 403]);
      for (const answer of [shown, ...answers]) for (const secret of ['Oldtown', 'Newtown', 'example.invalid', a.contactId]) expect(answer.text).not.toContain(secret);
      expect([await states(), await stored()]).toEqual([['proposed', 'written'], { city: 'Oldtown', email: 'heard@example.invalid' }]);
    });

    it('lets only a member with Use on contacts turn automatic writing on', async () => {
      await q('UPDATE voice_agent_profiles SET capture_auto_write=false WHERE account_id=$1 AND agent_id=$2', [a.accountId, a.agentId]);
      const capture = (method: string, body?: object) => call(() => import('@/app/api/voice/agents/[id]/capture/route'), `/api/voice/agents/${a.agentId}/capture`, { id: a.agentId }, method, body);
      const save = async (auto_write: boolean) => capture('PUT', { fields: ['city'], auto_write, version: JSON.parse((await capture('GET')).text).version });
      const saved = async () => (await q<{ on: boolean }>('SELECT capture_auto_write AS on FROM voice_agent_profiles WHERE account_id=$1 AND agent_id=$2', [a.accountId, a.agentId]))[0]?.on;
      await give('admin', { calls: 'admin', chats: 'admin', contacts: 'viewer' });
      expect([(await save(false)).status, (await save(true)).status, await saved()]).toEqual([200, 403, false]);
      await give('admin', { calls: 'admin', chats: 'admin', contacts: 'agent' });
      expect([(await save(true)).status, await saved()]).toEqual([200, true]);
      // Turning it off, or saving while it is on, asks for no more than before.
      await give('admin', { calls: 'admin', chats: 'admin', contacts: 'none' });
      expect([(await save(true)).status, (await save(false)).status, await saved()]).toEqual([200, 200, false]);
    });

    it('finds nothing with chats closed', async () => {
      await give('admin', { calls: 'admin', chats: 'none', contacts: 'admin' });
      expect([(await ofCall()).status, (await decide(city, APPROVE)).status, (await decide(email, UNDO)).status]).toEqual([404, 404, 404]);
      expect(JSON.parse((await waitingList()).text)).toMatchObject({ total: 0, items: [] });
      expect((await stored()).city).toBe('Oldtown');
    });

    it('lists them in needs review only for a member who may use calls, review them and view contacts', async () => {
      const open = { chats: 'admin', calls: 'agent', contacts: 'viewer' } as const;
      const seen = async () => {
        const [all, kind, count] = [await review(), await review('?kind=voice_field'), await review('?count=1')];
        expect([all.status, kind.status, count.status]).toEqual([200, 200, 200]);
        return [all.text.includes(city), JSON.parse(kind.text).total, JSON.parse(count.text).total];
      };
      await give('admin', open);
      expect(await seen()).toEqual([true, 1, 1]);
      for (const [access, restricted] of [[{ ...open, calls: 'viewer' }, []], [{ ...open, calls: 'none' }, []], [{ ...open, contacts: 'none' }, []], [open, ['voice.review']]] as const) {
        await give('admin', access, [...restricted]);
        expect(await seen(), JSON.stringify([access, restricted])).toEqual([false, 0, 0]);
      }
    });
  });

  it('lists and closes an unfinished step only for a member who may use calls and view contacts (ca2-b)', async () => {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_action_runs(account_id,call_id,step,action,state,code,updated_at)
      VALUES($1,$2,'x','hand_off','started','x',now()-interval '11 minutes') RETURNING id::text`, [a.accountId, chatCall]);
    const seen = async () => {
      const answers = [await call(() => import('@/app/api/needs-review/route'), '/api/needs-review'), await call(() => import('@/app/api/needs-review/route'), '/api/needs-review?kind=voice_action')];
      return answers.map((answer) => answer.text.includes(id));
    };
    const close = async () => (await call(() => import('@/app/api/needs-review/[id]/resolve/route'), `/api/needs-review/${id}/resolve`, { id }, 'POST', { action: 'was_sent' })).status;
    const open = { chats: 'admin', calls: 'agent', contacts: 'viewer' } as const;
    for (const access of [{ ...open, calls: 'viewer' }, { ...open, calls: 'none' }, { ...open, contacts: 'none' }] as const) {
      await give('admin', access);
      expect([await seen(), await close()], JSON.stringify(access)).toEqual([[false, false], 404]);
    }
    await give('admin', open);
    expect([await seen(), await close(), await seen()]).toEqual([[true, true], 200, [false, false]]);
  });

  it('opens the voice settings with Manage on calls and the feature only', async () => {
    const input = { enabled: false, recording_mode: 'off', retention_days: 30, default_max_call_seconds: 240, consent_confirmed: false };
    await give('admin', { calls: 'admin', chats: 'none', contacts: 'none', ai: 'none', settings: 'none' });
    expect((await settings()).status).toBe(200);
    expect(await settings(input)).toMatchObject({ status: 200, text: expect.stringContaining('"retention_days":30') });
    expect((await lines()).status).toBe(200);
    const asha = { words: [{ word: 'Asha', say: {} }] };
    expect((await names({ ...asha, version: JSON.parse((await names()).text).version })).status).toBe(200);
    expect(JSON.parse((await profile()).text).can_edit).toBe(true);
    for (const [access, restricted] of [[{ calls: 'agent', settings: 'admin', ai: 'admin' }, []], [{ calls: 'admin' }, ['voice.settings']]] as const) {
      await give('admin', access, [...restricted]);
      expect([(await settings()).status, (await settings({ ...input, retention_days: 60 })).status, (await lines()).status]).toEqual([403, 403, 403]);
      expect([(await names()).status, (await names({ words: [], version: '0123456789abcdef' })).status]).toEqual([403, 403]);
      expect(JSON.parse((await profile()).text).can_edit).toBe(false);
    }
    expect((await q<{ words: unknown }>('SELECT words FROM voice_settings WHERE account_id=$1', [a.accountId]))[0].words).toEqual(asha.words);
    expect((await q<{ d: number }>('SELECT retention_days AS d FROM voice_settings WHERE account_id=$1', [a.accountId]))[0].d).toBe(30);
  });
});
