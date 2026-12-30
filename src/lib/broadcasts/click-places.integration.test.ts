// Device and country of a campaign click (backlog 313 a), through the public route and the real roles.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/r/[token]/route';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { createCampaign } from './create-campaign';
import { appOrigin } from './tracking';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID(), templateA = randomUUID(), templateB = randomUUID();
const a: TenantContext = { accountId: A, userId: userA, role: 'agent' };
const b: TenantContext = { accountId: B, userId: userB, role: 'owner' };
const LINK = 'https://shop.example/sale', PEOPLE = 4;
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari', COMPUTER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0';
let owner: pg.Client;
let hop = 0;
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;
const places = (id: string) => q('SELECT variant_id, device, country, people FROM broadcast_click_places WHERE broadcast_id=$1 ORDER BY device, country, variant_id', [id]);
const clicks = async (id: string) => (await q('SELECT click_count FROM broadcasts WHERE id=$1', [id]))[0].click_count as number;
/** Every request comes from its own address, so the limit per link and address never decides. */
const open = (token: string, headers: Record<string, string> = {}, method = 'GET') => GET(new Request(`https://app.test/r/${token}`,
  { method, headers: { 'user-agent': PHONE, 'x-edge-country': 'IN', 'x-forwarded-for': `203.0.113.${(hop += 1)}`, ...headers } }), { params: Promise.resolve({ token }) });
async function campaign(ctx = a, templateId = templateA): Promise<{ id: string; tokens: string[] }> {
  const { id } = await createCampaign(ctx, { name: `Places ${randomUUID()}`, templateId, audience: { type: 'all' }, variables: {}, trackedUrl: LINK });
  return { id, tokens: (await q('SELECT click_token FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY id', [id])).map((r) => r.click_token) };
}
/** The numbers are stored after the answer. */
const soon = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000 });
const place = (device: string, country: string | null, people: number, variant_id: string | null = null) => ({ variant_id, device, country, people });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('device and country of campaign clicks on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Place test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Places A',$2),($3,'Places B',$4)", [A, userA, B, userB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent'),($3,$4,'owner')", [A, userA, B, userB]);
    const buttons = JSON.stringify([{ type: 'URL', text: 'Shop now', url: `${appOrigin()}/r/{{1}}`, example: 'abc' }]);
    for (const [template, account, user] of [[templateA, A, userA], [templateB, B, userB]]) {
      await q("INSERT INTO message_templates(id,account_id,user_id,name,body_text,status,buttons) VALUES($1,$2,$3,'places','Sale','APPROVED',$4::jsonb)", [template, account, user, buttons]);
      await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token) VALUES($1,$2,$3,'not-used-in-tests')", [account, user, `pn-${account}`]);
      await q("INSERT INTO contacts(account_id,user_id,name,phone) SELECT $1,$2,'P'||n,'1415777000'||n FROM generate_series(1,$3::int) n", [account, user, PEOPLE]);
    }
  });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { vi.stubEnv('CLICK_DETAILS_ENABLED', 'true'); vi.stubEnv('GEO_COUNTRY_HEADER', 'x-edge-country'); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('counts each person once, by device and country, and stores nothing about the visitor', async () => {
    const { id, tokens } = await campaign();
    const response = await open(tokens[0]);
    expect([response.status, response.headers.get('location')]).toEqual([302, LINK]);
    await soon(async () => expect(await places(id)).toEqual([place('mobile', 'IN', 1)]));
    // The same person again, on a computer in another country: only the first tap counts.
    await open(tokens[0], { 'user-agent': COMPUTER, 'x-edge-country': 'DE' });
    await open(tokens[1]);
    await open(tokens[2], { 'user-agent': COMPUTER, 'x-edge-country': '' });
    await open(tokens[3], { 'user-agent': COMPUTER, 'x-edge-country': '' });
    await soon(async () => expect(await places(id)).toEqual([place('desktop', null, 2), place('mobile', 'IN', 2)]));
    expect(await clicks(id)).toBe(4);

    expect((await q("SELECT column_name FROM information_schema.columns WHERE table_name='broadcast_click_places' ORDER BY 1")).map((r) => r.column_name))
      .toEqual(['account_id', 'broadcast_id', 'country', 'device', 'id', 'people', 'variant_id']);
    const stored = JSON.stringify(await q('SELECT * FROM broadcast_clicks WHERE broadcast_id=$1', [id]));
    expect(stored).not.toMatch(/203\.0\.113|iPhone|Windows/);
    expect((await q('SELECT count(*)::int AS n, count(ip_hash)::int AS hashed FROM broadcast_clicks WHERE broadcast_id=$1', [id]))[0]).toEqual({ n: 5, hashed: 0 });
  });

  it('keeps the versions of an A/B campaign apart', async () => {
    const { id, tokens } = await campaign();
    const [first, second] = await q(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name) VALUES($1,$2,0,'places'),($1,$2,1,'places') RETURNING id`, [A, id]);
    for (const [i, token] of tokens.entries()) await q('UPDATE broadcast_recipients SET variant_id=$2 WHERE click_token=$1', [token, i ? second.id : first.id]);
    for (const token of tokens) await open(token);
    await soon(async () => {
      const rows = await places(id);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([place('mobile', 'IN', 1, first.id), place('mobile', 'IN', 3, second.id)]));
    });
  });

  it('stores no device or country while the switch is off, and never without a valid link', async () => {
    const before = (await q('SELECT count(*)::int AS n FROM broadcast_click_places'))[0].n;
    for (const token of ['f'.repeat(32), 'not-a-token', "x' OR '1'='1"]) expect((await open(token)).status).toBe(404);
    const { id, tokens } = await campaign();
    for (const headers of [{ 'user-agent': 'WhatsApp/2.24.1 A' }, { 'user-agent': 'Googlebot/2.1' }]) expect((await open(tokens[0], headers)).status).toBe(302);
    expect((await open(tokens[0], {}, 'HEAD')).headers.get('location')).toBe(LINK);
    expect(await clicks(id)).toBe(0);
    vi.stubEnv('CLICK_DETAILS_ENABLED', '');
    expect((await open(tokens[0])).status).toBe(302);
    expect(await clicks(id)).toBe(1);
    // A later click that is counted proves that nothing of the earlier ones is still on its way.
    vi.stubEnv('CLICK_DETAILS_ENABLED', 'true');
    await open(tokens[1], { 'user-agent': COMPUTER });
    await soon(async () => expect(await places(id)).toEqual([place('desktop', 'IN', 1)]));
    expect((await q('SELECT count(*)::int AS n FROM broadcast_click_places'))[0].n).toBe(before + 1);
  });

  it('opens the link and counts the click while the table is not there, and opens it when the click cannot be stored', async () => {
    const { id, tokens } = await campaign();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await q('ALTER TABLE broadcast_click_places RENAME TO broadcast_click_places_away');
    try {
      const response = await open(tokens[0]);
      expect([response.status, response.headers.get('location')]).toEqual([302, LINK]);
      expect(await clicks(id)).toBe(1);
      await soon(() => expect(log).toHaveBeenCalledWith('[click] device and country not counted', { category: expect.any(String), code: '42P01', people: 1 }));
    } finally { await q('ALTER TABLE broadcast_click_places_away RENAME TO broadcast_click_places'); }
    await q('REVOKE INSERT ON broadcast_clicks FROM bodhinox_worker');
    try {
      const response = await open(tokens[1]);
      expect([response.status, response.headers.get('location')]).toEqual([302, LINK]);
    } finally { await q('GRANT INSERT ON broadcast_clicks TO bodhinox_worker'); }
    expect(log).toHaveBeenLastCalledWith('[click] not recorded', { category: expect.any(String), code: '42501', clicks: 1 });
    // Rolled back as a whole: not half a click. Another error than a held row is never repeated; the next tap counts.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(await clicks(id)).toBe(1);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/203\.0\.113|shop\.example|iPhone/);
    await open(tokens[1]);
    expect(await clicks(id)).toBe(2);
    await soon(async () => expect(await places(id)).toEqual([place('mobile', 'IN', 1)]));
  });

  it('keeps every workspace to its own numbers; members cannot read or write them', async () => {
    const mine = await campaign(), theirs = await campaign(b, templateB);
    await open(mine.tokens[0]);
    await open(theirs.tokens[0], { 'user-agent': COMPUTER, 'x-edge-country': 'DE' });
    await soon(async () => expect([await places(mine.id), await places(theirs.id)]).toEqual([[place('mobile', 'IN', 1)], [place('desktop', 'DE', 1)]]));
    const seen = (ctx: TenantContext, db: ReturnType<typeof getPrisma>) => withTenant(ctx, (tx) => tx.$queryRaw<{ broadcast_id: string }[]>`
      SELECT broadcast_id::text FROM broadcast_click_places WHERE broadcast_id = ANY(${[mine.id, theirs.id]}::uuid[])`, db);
    expect([await seen(a, getWorkerPrisma()), await seen(b, getWorkerPrisma())]).toEqual([[{ broadcast_id: mine.id }], [{ broadcast_id: theirs.id }]]);
    for (const ctx of [a, { ...a, role: 'owner' as const }, b])
      await expect(seen(ctx, getPrisma()), 'no member reads the raw numbers').rejects.toThrow(/permission denied/i);
    expect(await q("SELECT policyname, roles::text FROM pg_policies WHERE tablename='broadcast_click_places'")).toEqual([{ policyname: 'worker_write', roles: '{bodhinox_worker}' }]);

    const add = (ctx: TenantContext, account: string, broadcast: string, db: ReturnType<typeof getPrisma>) => withTenant(ctx, (tx) => tx.$executeRaw`
      INSERT INTO broadcast_click_places(account_id,broadcast_id,device) VALUES(${account}::uuid,${broadcast}::uuid,'tablet')`, db);
    await expect(add(a, A, mine.id, getPrisma()), 'the app role cannot write').rejects.toThrow(/permission denied/i);
    await expect(add(b, A, mine.id, getWorkerPrisma()), 'row of another workspace').rejects.toThrow(/row-level security/i);
    await expect(add(b, B, mine.id, getWorkerPrisma()), 'campaign of another workspace').rejects.toThrow(/broadcast_click_places_broadcast_fkey|foreign key/i);
    expect(await withTenant(b, (tx) => tx.$executeRaw`UPDATE broadcast_click_places SET people=99 WHERE broadcast_id=${mine.id}::uuid`, getWorkerPrisma())).toBe(0);

    await q('DELETE FROM broadcasts WHERE id=$1', [mine.id]);
    expect([await places(mine.id), (await places(theirs.id)).length]).toEqual([[], 1]);
  });

  /** One campaign and `people` more recipients with a link. */
  async function crowd(people: number) {
    const { id } = await campaign();
    const rows = await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,status,click_token)
      SELECT $1,$2,'sent',replace(gen_random_uuid()::text,'-','') FROM generate_series(1,$3::int) RETURNING click_token`, [A, id, people]);
    return { id, tokens: rows.map((r) => r.click_token as string) };
  }

  it('answers every tap while the row of its numbers is held, with two connections waiting at most', async () => {
    const { id, tokens } = await crowd(80);
    await open(tokens[0]);
    await soon(async () => expect(await places(id)).toEqual([place('mobile', 'IN', 1)]));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const holder = new pg.Client({ connectionString: ownerUrl });
    await holder.connect();
    let most = 0;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM broadcast_click_places WHERE broadcast_id=$1 FOR UPDATE', [id]);
      const started = Date.now();
      for (let at = 1; at < 79; at += 13) {
        const answers = await Promise.all(tokens.slice(at, at + 13).map((token) => open(token)));
        expect(answers.every((answer) => answer.status === 302 && answer.headers.get('location') === LINK)).toBe(true);
        most = Math.max(most, (await q("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'INSERT INTO broadcast_click_places%'"))[0].n);
      }
      // Without the limit the taps wait for the pool until the counters give up.
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally { await holder.query('ROLLBACK'); await holder.end(); }
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(2);
    // Every click itself is counted, also when 13 at a time change the same campaign.
    expect(await clicks(id)).toBe(79);
    await open(tokens[79]);
    await soon(async () => expect((await places(id))[0].people).toBeGreaterThan(1));
    expect((await places(id))[0].people).toBeLessThanOrEqual(80);
  });

  it('counts every click exactly once after the campaign itself was held for longer than a tap waits', async () => {
    const { id, tokens } = await crowd(60);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const holder = new pg.Client({ connectionString: ownerUrl });
    await holder.connect();
    const answers: Promise<Response>[] = [];
    let released = 0;
    try {
      await holder.query('BEGIN');
      // As the release of an A/B winner and "Cancel remaining" do.
      await holder.query('SELECT 1 FROM broadcasts WHERE id=$1 FOR UPDATE', [id]);
      const end = Date.now() + 5_000;
      for (const token of tokens) {
        answers.push(open(token));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // The first visitors go on although the row is still held.
      expect((await answers[0]).headers.get('location')).toBe(LINK);
      expect(Date.now()).toBeLessThan(end);
      expect(await clicks(id)).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, end - Date.now()));
      released = Date.now();
    } finally { await holder.query('ROLLBACK'); await holder.end(); }
    for (const answer of await Promise.all(answers)) expect([answer.status, answer.headers.get('location')]).toEqual([302, LINK]);
    await soon(async () => expect(await clicks(id)).toBe(60));
    // Nothing comes twice afterwards.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(await clicks(id)).toBe(60);
    expect(await q('SELECT count(*)::int AS n, count(DISTINCT recipient_id)::int AS people FROM broadcast_clicks WHERE broadcast_id=$1', [id])).toEqual([{ n: 60, people: 60 }]);
    await soon(async () => expect(await places(id)).toEqual([place('mobile', 'IN', 60)]));
    // A click recorded later keeps the time of the tap.
    expect((await q('SELECT count(*)::int AS n FROM broadcast_clicks WHERE broadcast_id=$1 AND clicked_at < to_timestamp($2::float8 / 1000)', [id, released - 1_000]))[0].n).toBeGreaterThan(0);
    expect(log).not.toHaveBeenCalled();
  });

  it('forces row security and has both keys validated', async () => {
    expect((await q("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='broadcast_click_places'"))[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    expect(await q("SELECT conname, convalidated FROM pg_constraint WHERE conrelid='broadcast_click_places'::regclass AND contype='f' AND conname LIKE 'broadcast_click_places%_fkey' ORDER BY 1"))
      .toEqual(['account_id', 'broadcast', 'variant'].map((name) => ({ conname: `broadcast_click_places_${name}_fkey`, convalidated: true })));
  });
});
