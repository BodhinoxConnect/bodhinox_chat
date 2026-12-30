// Clicks per button of a campaign (backlog 313 b), through the query, the address's switch and the real roles.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';

const account = vi.hoisted(() => ({ now: null as unknown }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()), getCurrentAccount: async () => account.now,
}));
import { GET } from '@/app/api/broadcasts/[id]/button-clicks/route';
import { buttonClicks } from './button-clicks';
import { appOrigin } from './tracking';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), viewerA = randomUUID(), limitedA = randomUUID(), ownerB = randomUUID();
const a: TenantContext = { accountId: A, userId: ownerA, role: 'owner' };
let owner: pg.Client;
let number: string;
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;

interface Person { recipient: string; conversation: string; message: string }
/** A sent campaign to `people` contacts of workspace A, with its message in each chat. */
async function campaign(template: string, people: number, { tracked = true, versions = [] as string[] } = {}) {
  const [{ id }] = await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,tracked_url,whatsapp_config_id)
    VALUES($1,$2,'Buttons',$3,'en_US','sent',$4,$5) RETURNING id`, [A, ownerA, template, tracked ? 'https://shop.example/sale' : null, number]);
  const variants: string[] = [];
  for (const [i, name] of versions.entries()) variants.push((await q(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,click_tracked)
    VALUES($1,$2,$3,$4,$5) RETURNING id`, [A, id, i, name, i === 0]))[0].id);
  const sent: Person[] = [];
  for (let i = 0; i < people; i += 1) {
    const meta = `wamid.${randomUUID()}`;
    const [{ id: contact }] = await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'P',$3) RETURNING id", [A, ownerA, `1415${String(Math.random()).slice(2, 11)}`]);
    const [{ id: conversation }] = await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, contact, number]);
    const [{ id: message }] = await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
      VALUES($1,$2,'bot','template','Sale',$3) RETURNING id`, [A, conversation, meta]);
    const [{ id: recipient }] = await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,whatsapp_message_id,variant_id)
      VALUES($1,$2,$3,'delivered',$4,$5) RETURNING id`, [A, id, contact, meta, variants.length ? variants[i % variants.length] : null]);
    sent.push({ recipient, conversation, message });
  }
  return { id: id as string, sent };
}
const tap = (p: Person, text: string, replyId: string | null = text) => q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,reply_to_message_id,interactive_reply_id)
  VALUES($1,$2,'customer','interactive',$3,$4,$5,$6)`, [A, p.conversation, text, `wamid.${randomUUID()}`, p.message, replyId]);
async function click(id: string, p: Person, times = 1) {
  await q('UPDATE broadcast_recipients SET clicked_at=now() WHERE id=$1', [p.recipient]);
  for (let i = 0; i < times; i += 1) await q('INSERT INTO broadcast_clicks(account_id,broadcast_id,recipient_id) VALUES($1,$2,$3)', [A, id, p.recipient]);
}
const places = (id: string, device: string, country: string | null, people: number) =>
  q('INSERT INTO broadcast_click_places(account_id,broadcast_id,device,country,people) VALUES($1,$2,$3,$4,$5)', [A, id, device, country, people]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('clicks per button on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Button test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, viewerA, limitedA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Buttons A',$2),($3,'Buttons B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'viewer'),($1,$4,'agent'),($5,$6,'owner')", [A, ownerA, viewerA, limitedA, B, ownerB]);
    number = (await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token) VALUES($1,$2,$3,'not-used-in-tests') RETURNING id", [A, ownerA, `pn-${A}`]))[0].id;
    // Limited to a list of channels with nothing on it.
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, limitedA]);
    const link = { type: 'URL', text: 'Shop now', url: `${appOrigin()}/r/{{1}}`, example: 'abc' };
    const answer = (text: string) => ({ type: 'QUICK_REPLY', text });
    for (const [name, buttons] of [['both', [answer('Yes'), link, answer('No')]], ['second', [answer('Yes'), answer('Later')]]] as const)
      await q("INSERT INTO message_templates(account_id,user_id,name,language,body_text,status,buttons) VALUES($1,$2,$3,'en_US','Sale','APPROVED',$4::jsonb)", [A, ownerA, name, JSON.stringify(buttons)]);
  });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, viewerA, limitedA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { vi.stubEnv('CLICK_DETAILS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('counts people per button by its name, and all opens of the link', async () => {
    const { id, sent } = await campaign('both', 4);
    await click(id, sent[0], 3);
    await click(id, sent[1]);
    await tap(sent[0], 'Yes');
    await tap(sent[0], 'Yes');
    await tap(sent[0], 'No');
    await tap(sent[1], 'Yes');
    // No longer in the template; and text the customer wrote, which is not a button.
    await tap(sent[2], 'Old name');
    await tap(sent[3], 'My address', null);
    expect(await buttonClicks(a, id)).toEqual({
      versions: [{ label: null, link: { name: 'Shop now', people: 2, opens: 4 },
        answers: [{ name: 'Yes', people: 2 }, { name: 'No', people: 1 }, { name: 'Old name', people: 1 }] }],
      devices: [], countries: [],
    });
  });

  it('still counts when the template is gone', async () => {
    const { id, sent } = await campaign('deleted_template', 1);
    await click(id, sent[0]);
    await tap(sent[0], 'Yes');
    expect((await buttonClicks(a, id))?.versions).toEqual([{ label: null, link: { name: null, people: 1, opens: 1 }, answers: [{ name: 'Yes', people: 1 }] }]);
  });

  it('keeps the versions of an A/B campaign apart', async () => {
    const { id, sent } = await campaign('both', 4, { versions: ['both', 'second'] });
    await click(id, sent[0], 2);
    await tap(sent[0], 'Yes');
    for (const p of [sent[1], sent[3]]) await tap(p, 'Yes');
    expect((await buttonClicks(a, id))?.versions).toEqual([
      { label: 'A', link: { name: 'Shop now', people: 1, opens: 2 }, answers: [{ name: 'Yes', people: 1 }, { name: 'No', people: 0 }] },
      { label: 'B', link: null, answers: [{ name: 'Yes', people: 2 }, { name: 'Later', people: 0 }] },
    ]);
  });

  it('adds up device and country, fewer than 5 people never by name', async () => {
    const { id, sent } = await campaign('both', 9);
    for (const p of sent) await click(id, p);
    await places(id, 'mobile', 'IN', 5);
    await places(id, 'mobile', 'DE', 1);
    await places(id, 'desktop', 'IN', 1);
    await places(id, 'tablet', null, 1);
    const found = await buttonClicks({ accountId: A, userId: viewerA, role: 'viewer' }, id);
    expect(found?.devices).toEqual([{ key: 'mobile', people: 6 }, { key: 'other', people: 2 }, { key: null, people: 1 }]);
    expect(found?.countries).toEqual([{ key: 'IN', people: 6 }, { key: 'other', people: 1 }, { key: null, people: 2 }]);
  });

  it('answers only for a campaign of the workspace, on a number the member may use, with the switch and the plan', async () => {
    const { id, sent } = await campaign('both', 1);
    await tap(sent[0], 'Yes');
    const ask = async (accountId: string, userId: string, role: string, of = id) => {
      account.now = { accountId, userId, role, account: { id: accountId, name: 'x' } };
      return GET(new Request(`https://app.test/api/broadcasts/${of}/button-clicks`), { params: Promise.resolve({ id: of }) });
    };
    const ok = await ask(A, viewerA, 'viewer');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect((await ask(B, ownerB, 'owner')).status).toBe(404);
    expect((await ask(A, limitedA, 'agent')).status).toBe(404);
    expect((await ask(A, ownerA, 'owner', 'not-an-id')).status).toBe(404);
    vi.stubEnv('CLICK_DETAILS_ENABLED', '');
    expect((await ask(A, ownerA, 'owner')).status).toBe(404);
    vi.stubEnv('CLICK_DETAILS_ENABLED', 'true');
    // A plan without click tracking.
    const [plan] = await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version
      WHERE (v.features->>'click_tracking') IS DISTINCT FROM 'true' LIMIT 1
      ON CONFLICT (account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, plan_version_id=EXCLUDED.plan_version_id RETURNING plan_id`, [A]);
    expect(plan).toBeDefined();
    expect((await ask(A, ownerA, 'owner')).status).toBe(402);
  });
});
