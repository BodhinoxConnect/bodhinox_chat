// A02 (209) on PostgreSQL: POST /api/conversations/{id}/typing through the constrained roles, with a fake Meta. What counts
// is when Meta is NOT called: on WhatsApp the call shows the customer blue ticks.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ session: {} as { accountId: string; userId: string; role: 'owner' | 'agent' | 'viewer' } }));
vi.mock('@/lib/auth/account', async (original) => {
  const real = await original<typeof import('@/lib/auth/account')>();
  const { hasMinRole } = await import('@/lib/auth/roles');
  return { ...real, requireRole: async (minimum: Parameters<typeof hasMinRole>[1]) => {
    if (!hasMinRole(h.session.role, minimum)) throw new real.ForbiddenError('Insufficient workspace role');
    return { ...h.session };
  } };
});

import { POST } from '@/app/api/conversations/[id]/typing/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';

const ownerUrl = process.env.TEST_DATABASE_URL, appUrl = process.env.TEST_APP_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (process.env.TEST_AUTH_DATABASE_URL) process.env.AUTH_DATABASE_URL = process.env.TEST_AUTH_DATABASE_URL;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), otherAgent = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-7), phoneNumberId = `84${seed}1`;
let owner: pg.Client, configId = '', instagramId = '', serial = 0;
const rows = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const as = (userId: string, role: typeof h.session.role = 'agent', accountId = A) => { h.session = { accountId, userId, role }; };
const meta = vi.fn();
const calls = () => meta.mock.calls.map(([url, init]) => ({ url: String(url), body: JSON.parse((init as RequestInit).body as string) }));

async function chat({ last = '1 hour' as string | null, channel = 'whatsapp', blocked = false, origin = null as string | null, assigned = null as string | null } = {}) {
  const [contact] = await rows('INSERT INTO contacts(account_id,user_id,phone,name,blocked_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [A, ownerA, channel === 'whatsapp' ? `9198${seed}${String(++serial).padStart(3, '0').slice(-3)}` : '', 'Typing test', blocked ? new Date() : null]);
  const [c] = await rows("INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,assigned_agent_id,status) VALUES($1,$2,$3,$4,$5,$6,$7,'open') RETURNING id::text",
    [A, ownerA, contact.id, channel, channel === 'whatsapp' ? configId : null, channel === 'instagram' ? instagramId : null, assigned]);
  if (channel === 'instagram') await rows("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)", [A, contact.id, instagramId, `99${seed}${++serial}`]);
  const wamid = `wamid.t${seed}${++serial}`;
  if (last) await rows("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at,coexistence_origin) VALUES($1,$2,'customer','text','private words',$3,now()-$4::interval,$5)",
    [A, c.id, wamid, last, origin]);
  return { id: c.id as string, wamid };
}
const typing = async (id: string) => (await POST(new Request('http://localhost/x', { method: 'POST' }), { params: Promise.resolve({ id }) })).status;
const receipts = (on: boolean) => rows(`INSERT INTO workspace_inbox_settings(account_id,send_read_receipts) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET send_read_receipts=EXCLUDED.send_read_receipts`, [A, on]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('the customer sees typing (A02)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if ((await rows('SELECT current_database() AS name'))[0].name !== 'bodhinox_test') throw new Error('Requires the isolated bodhinox_test database');
    await rows("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Typing test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, agentA, otherAgent, viewerA, ownerB]]);
    await rows("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Typing A',$2),($3,'Typing B',$4)", [A, ownerA, B, ownerB]);
    await rows("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')", [A, ownerA, agentA, otherAgent, viewerA, B, ownerB]);
    configId = (await rows("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,connected_at) VALUES($1,$2,$3,$4,'connected',now()) RETURNING id::text",
      [A, ownerA, phoneNumberId, encrypt('test-only-token')]))[0].id;
    instagramId = (await rows(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'typing.test',$3,$4,$5) RETURNING id::text`,
      [A, `77${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], ownerA]))[0].id;
  });
  beforeEach(async () => {
    for (const [name, value] of Object.entries({ INBOX_CUSTOMER_TYPING_ENABLED: 'true', READ_RECEIPTS_ENABLED: 'true', INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123',
      INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(name, value);
    meta.mockReset().mockImplementation(async () => new Response('{"success":true}', { status: 200 }));
    vi.stubGlobal('fetch', meta);
    as(agentA);
    await receipts(true);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await rows('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await rows('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, otherAgent, viewerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it("WhatsApp: names the customer's newest message, and one call in 18 seconds per chat whoever writes", async () => {
    const c = await chat(), other = await chat();
    expect(await typing(c.id)).toBe(204);
    expect(calls()).toEqual([{ url: expect.stringContaining(`/${phoneNumberId}/messages`),
      body: { messaging_product: 'whatsapp', status: 'read', message_id: c.wamid, typing_indicator: { type: 'text' } } }]);
    as(otherAgent);
    expect(await typing(c.id)).toBe(204);
    expect(meta).toHaveBeenCalledTimes(1);
    expect(await typing(other.id)).toBe(204);
    expect(meta).toHaveBeenCalledTimes(2);
    expect(await rows('SELECT 1 FROM jobs WHERE tenant_id=$1', [A])).toEqual([]);
  });

  it('WhatsApp: no call at all without read receipts, by the setting or the switch', async () => {
    const c = await chat();
    await receipts(false);
    expect(await typing(c.id)).toBe(204);
    await receipts(true);
    vi.stubEnv('READ_RECEIPTS_ENABLED', '');
    expect(await typing(c.id)).toBe(204);
    expect(meta).not.toHaveBeenCalled();
    // The refusals above did not use up the chat's turn.
    vi.stubEnv('READ_RECEIPTS_ENABLED', 'true');
    await typing(c.id);
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('no call in a closed window, to a blocked contact, for an imported message, from a disconnected number, or a blocked, demo or suspended workspace', async () => {
    for (const c of [await chat({ last: '25 hours' }), await chat({ last: null }), await chat({ blocked: true }), await chat({ origin: 'history' })])
      expect(await typing(c.id)).toBe(204);
    const c = await chat();
    await rows('INSERT INTO account_lifecycle(account_id,block_manual) VALUES($1,true) ON CONFLICT(account_id) DO UPDATE SET block_manual=true', [A]);
    expect(await typing(c.id)).toBe(204);
    await rows('UPDATE account_lifecycle SET block_manual=false WHERE account_id=$1', [A]);
    await rows("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'basic','suspended') ON CONFLICT(account_id) DO UPDATE SET status='suspended'", [A]);
    expect(await typing(c.id)).toBe(204);
    expect(await typing((await chat({ channel: 'instagram' })).id)).toBe(204);
    await rows("UPDATE account_subscriptions SET status='active' WHERE account_id=$1", [A]);
    await rows('UPDATE accounts SET is_demo=true WHERE id=$1', [A]);
    expect(await typing(c.id)).toBe(204);
    await rows('UPDATE accounts SET is_demo=false WHERE id=$1', [A]);
    await rows("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [configId]);
    expect(await typing(c.id)).toBe(204);
    await rows("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [configId, encrypt('test-only-token')]);
    expect(meta).not.toHaveBeenCalled();
  });

  it("404 for another workspace's chat, one the member may not see and a wrong id; 403 for a viewer; 404 with the switch off", async () => {
    const c = await chat({ assigned: otherAgent });
    as(ownerB, 'owner', B);
    expect(await typing(c.id)).toBe(404);
    as(agentA);
    expect(await typing('nope')).toBe(404);
    await rows("UPDATE workspace_inbox_settings SET agent_visibility='assigned_or_team' WHERE account_id=$1", [A]);
    expect(await typing(c.id)).toBe(404);
    await rows("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
    as(viewerA, 'viewer');
    expect(await typing(c.id)).toBe(403);
    as(agentA);
    vi.stubEnv('INBOX_CUSTOMER_TYPING_ENABLED', '1');
    expect(await typing(c.id)).toBe(404);
    expect(meta).not.toHaveBeenCalled();
  });

  it('Instagram: its own action, without read receipts, inside 24 hours only', async () => {
    await receipts(false);
    const c = await chat({ channel: 'instagram' });
    expect(await typing(c.id)).toBe(204);
    expect(calls()).toEqual([{ url: expect.stringContaining('/messages'), body: { recipient: { id: expect.any(String) }, sender_action: 'typing_on' } }]);
    await typing((await chat({ channel: 'instagram', last: '25 hours' })).id);
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('is silent when Meta refuses or does not answer, and never tries again', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    meta.mockImplementationOnce(async () => new Response('{"error":{"message":"private","code":100}}', { status: 400 }));
    expect(await typing((await chat()).id)).toBe(204);
    meta.mockImplementationOnce(async () => { throw new Error('timeout'); });
    expect(await typing((await chat()).id)).toBe(204);
    expect(meta).toHaveBeenCalledTimes(2);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
