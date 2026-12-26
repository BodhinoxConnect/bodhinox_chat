// AI calls and a member with a custom role (v3.2-a): reading a call and the voice settings follow the role's level of calls and
// its own list, which calls a member sees follows chats. Real routes, session and database.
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

  it('opens the voice settings with Manage on calls and the feature only', async () => {
    const input = { enabled: false, recording_mode: 'off', retention_days: 30, default_max_call_seconds: 240, consent_confirmed: false };
    await give('admin', { calls: 'admin', chats: 'none', contacts: 'none', ai: 'none', settings: 'none' });
    expect((await settings()).status).toBe(200);
    expect(await settings(input)).toMatchObject({ status: 200, text: expect.stringContaining('"retention_days":30') });
    expect((await lines()).status).toBe(200);
    expect(JSON.parse((await profile()).text).can_edit).toBe(true);
    for (const [access, restricted] of [[{ calls: 'agent', settings: 'admin', ai: 'admin' }, []], [{ calls: 'admin' }, ['voice.settings']]] as const) {
      await give('admin', access, [...restricted]);
      expect([(await settings()).status, (await settings({ ...input, retention_days: 60 })).status, (await lines()).status]).toEqual([403, 403, 403]);
      expect(JSON.parse((await profile()).text).can_edit).toBe(false);
    }
    expect((await q<{ d: number }>('SELECT retention_days AS d FROM voice_settings WHERE account_id=$1', [a.accountId]))[0].d).toBe(30);
  });
});
