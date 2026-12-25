import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const jar = vi.hoisted(() => ({ cookies: {} as Record<string, string> }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (jar.cookies[name] ? { name, value: jar.cookies[name] } : undefined) }),
  headers: async () => new Headers({ host: 'app.example.test' }),
}));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  getMedia: vi.fn(async () => ({ object: { Body: { transformToWebStream: () => new Blob(['img']).stream() } }, contentType: 'image/png' })),
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { findMediaReferences } from '@/lib/inbox/media-library';
import { loadShopGate, loadShopHome } from '@/lib/commerce/public-shop';
import { getDrafts, parseDraftAction, runDraftAction } from '@/lib/commerce/shop-drafts';
import { previewCookieName, previewToken } from '@/lib/commerce/shop-preview-token';
import { openPreview } from '@/lib/commerce/shop-preview-visit';
import { getPlans, handleThemePlanJob, parsePlanAction, reviveThemePlanJobs, runPlanAction } from '@/lib/commerce/shop-publish-plans';
import { getThemeEditor, parseDraftInput, parseThemeAction, runThemeAction, saveThemeDraft } from '@/lib/commerce/shop-theme';
import { GET as media } from '@/app/api/public/store/[handle]/media/[mediaId]/route';

// Named drafts, preview links and planned publishing on PostgreSQL: another shop sees and changes nothing, agents only look, a preview
// link shows the draft to its holder alone and stops when it is taken back or over, and a planned design goes live once, comes back once
// and never over something published since.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'cd'.repeat(32);

const account = randomUUID(), other = randomUUID(), owner = randomUUID(), picture = randomUUID();
const handle = `dr-${account.slice(0, 8)}`, otherHandle = `dr-${other.slice(0, 8)}`;
const admin = { accountId: account, userId: owner, role: 'admin' as const }, agent = { ...admin, role: 'agent' as const };
const stranger = { accountId: other, userId: owner, role: 'admin' as const };
let db: pg.Client;

const doc = (heading: string, image?: string) => ({
  template: 'beauty', theme: { colors: { primary: '#aa3355' } },
  sections: [{ id: 'hero01', type: 'banner', settings: { heading } }, ...(image ? [{ id: 'pic001', type: 'image_text', settings: { image: `media:${image}`, heading: 'By hand', text: 'Small batches.' } }] : [])],
  menu: [], footer: { text: 'Family' }, pages: {}, policies: {},
});
const version = async (ctx = admin) => (await getThemeEditor(ctx)).draftVersion;
const write = async (heading: string, image?: string) => saveThemeDraft(admin, parseDraftInput({ expectedDraftVersion: await version(), document: doc(heading, image) }));
const act = (body: Record<string, unknown>, ctx: typeof admin | typeof agent = admin) => runDraftAction(ctx, parseDraftAction(body));
const headingLive = async () => (await db.query('SELECT document FROM shop_storefronts WHERE account_id=$1', [account])).rows[0].document?.sections?.[0].settings.heading;
const headingShown = async () => (await loadShopHome(handle))?.content.sections[0].settings.heading;
const inMinutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('drafts, preview links and planned publishing on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'Draft owner','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Draft shop',$3),($2,'Draft other',$3)", [account, other, owner]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [account, other, owner]);
    await q("INSERT INTO commerce_settings(account_id,currency,checkout_enabled) VALUES($1,'INR',true),($2,'INR',true)", [account, other]);
    await q(`INSERT INTO media_objects(id,account_id,uploaded_by,object_key,bucket,content_type,byte_size,original_name,in_library)
      VALUES($1,$2,$3,'dr/pic.png','chat-media','image/png',10,'pic.png',true)`, [picture, account, owner]);
    await q(`INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness'),($3,$4,true,'fashion')`, [account, handle, other, otherHandle]);
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('keeps drafts under a name and brings one back, for this shop only', async () => {
    await write('Summer');
    const { drafts: [summer] } = await act({ action: 'save', name: ' Summer look ', expectedDraftVersion: await version() });
    expect(summer).toMatchObject({ name: 'Summer look' });
    await write('Winter');
    await expect(act({ action: 'load', id: summer.id, expectedDraftVersion: (await version()) - 1 })).rejects.toMatchObject({ code: 'conflict' });
    expect(await act({ action: 'load', id: summer.id, expectedDraftVersion: await version() })).toMatchObject({ loaded: true });
    expect((await getThemeEditor(admin)).draft.sections[0].settings.heading).toBe('Summer');
    expect(await headingLive()).toBeUndefined();

    expect((await act({ action: 'duplicate', id: summer.id, name: 'Copy' })).drafts).toHaveLength(2);
    expect((await getDrafts(stranger)).drafts).toEqual([]);
    for (const action of ['rename', 'delete', 'duplicate']) await expect(runDraftAction(stranger, parseDraftAction({ action, id: summer.id, name: 'Mine' }))).rejects.toMatchObject({ code: 'not_found' });
    expect((await getDrafts(agent)).drafts).toHaveLength(2);
    await expect(act({ action: 'delete', id: summer.id }, agent)).rejects.toThrow();
    for (let n = 3; n <= 10; n++) await act({ action: 'duplicate', id: summer.id, name: `Copy ${n}` });
    await expect(act({ action: 'duplicate', id: summer.id, name: 'Too many' })).rejects.toMatchObject({ code: 'draft_limit' });
  });

  it('shows the draft to the holder of a preview link and to nobody else', async () => {
    await write('Secret', picture);
    const { links: [link] } = await act({ action: 'link', days: 1, label: 'Photographer' });
    const token = previewToken(account, link.id);
    expect(link.url).toContain(`/s/${handle}/preview/${token}`);
    expect((await getDrafts(agent)).links[0].url).toBeNull();
    const see = (id = picture) => media(new Request('https://app.example.test/x'), { params: Promise.resolve({ handle, mediaId: id }) });

    expect(await headingShown()).not.toBe('Secret');
    expect((await see()).status).toBe(404);
    jar.cookies = { [previewCookieName(handle)]: token };
    expect(await headingShown()).toBe('Secret');
    expect((await loadShopGate(handle))?.shop).toMatchObject({ preview: true, checkoutOpen: false, ordering: { otp: false, whatsapp: false } });
    const image = await see();
    expect([image.status, image.headers.get('cache-control')]).toEqual([200, 'private, max-age=300']);
    // Also before the shop is published, and never as another shop.
    await db.query('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
    expect(await headingShown()).toBe('Secret');
    expect(await openPreview(otherHandle, token)).toBeNull();
    await db.query('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
    jar.cookies = {};
    expect(await headingShown()).not.toBe('Secret');

    expect(await openPreview(handle, token, new Date(Date.now() + 25 * 3_600_000))).toBeNull();
    await expect(runDraftAction(stranger, parseDraftAction({ action: 'unlink', id: link.id }))).rejects.toMatchObject({ code: 'not_found' });
    await act({ action: 'unlink', id: link.id });
    expect(await openPreview(handle, token)).toBeNull();
  });

  it('puts a planned design live once and brings the one from before back once', async () => {
    await write('Everyday');
    await runThemeAction(admin, parseThemeAction({ action: 'publish', expectedDraftVersion: await version() }));
    await write('Diwali');
    const plan = async (from: number, to: number | null, name: string) => (await runPlanAction(admin, parsePlanAction({
      action: 'schedule', name, publishAt: inMinutes(from), revertAt: to && inMinutes(to), expectedDraftVersion: await version(),
    }))).find((p) => p.name === name)!;
    const sale = await plan(60, 120, 'Sale');
    await expect(plan(90, null, 'Clash')).rejects.toMatchObject({ code: 'plan_overlap' });
    const jobs = async () => (await db.query('SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 ORDER BY created_at', [account, 'shop.theme_plan'])).rows.map((r) => r.payload.step);
    expect(await jobs()).toEqual(['publish']);

    // Changes after planning are not in the plan, and publishing it leaves the draft alone.
    await write('Later idea');
    await handleThemePlanJob(other, { planId: sale.id, step: 'publish' });
    expect(await headingLive()).toBe('Everyday');
    await handleThemePlanJob(account, { planId: sale.id, step: 'publish' });
    const count = async () => (await db.query('SELECT count(*)::int AS n FROM shop_theme_versions WHERE account_id=$1', [account])).rows[0].n;
    const after = await count();
    await handleThemePlanJob(account, { planId: sale.id, step: 'publish' });
    expect([await headingLive(), await count(), await jobs()]).toEqual(['Diwali', after, ['publish', 'revert']]);
    expect((await getThemeEditor(admin)).draft.sections[0].settings.heading).toBe('Later idea');
    await handleThemePlanJob(account, { planId: sale.id, step: 'revert' });
    await handleThemePlanJob(account, { planId: sale.id, step: 'revert' });
    expect([await headingLive(), await count()]).toEqual(['Everyday', after + 1]);
    expect((await getPlans(admin)).find((p) => p.id === sale.id)).toMatchObject({ status: 'done', problem: null });

    // Something published meanwhile stays.
    const next = await plan(60, 120, 'Next');
    await handleThemePlanJob(account, { planId: next.id, step: 'publish' });
    await write('Newest');
    await runThemeAction(admin, parseThemeAction({ action: 'publish', expectedDraftVersion: await version() }));
    await handleThemePlanJob(account, { planId: next.id, step: 'revert' });
    expect(await headingLive()).toBe('Newest');
    expect((await getPlans(admin)).find((p) => p.id === next.id)).toMatchObject({ status: 'done', problem: 'changed' });
  });

  it('tells an open editor of a planned change, notes what the worker did, and ends one plan before the next begins', async () => {
    const schedule = async (from: number, to: number, name: string) => (await runPlanAction(admin, parsePlanAction({
      action: 'schedule', name, publishAt: inMinutes(from), revertAt: inMinutes(to), expectedDraftVersion: await version(),
    }))).find((p) => p.name === name)!;
    await write('First');
    const first = await schedule(60, 120, 'First');
    await write('Second');
    const second = await schedule(180, 240, 'Second');
    const usual = await headingLive();
    // An editor open on the shop without a draft must not save the old design over the planned one.
    await runThemeAction(admin, parseThemeAction({ action: 'discard', expectedDraftVersion: await version() }));
    const seen = await version();
    await handleThemePlanJob(account, { planId: first.id, step: 'publish' });
    await expect(saveThemeDraft(admin, parseDraftInput({ expectedDraftVersion: seen, document: doc('Stale') }))).rejects.toMatchObject({ code: 'conflict' });
    expect(await headingLive()).toBe('First');
    // The way back of the first one is late: the second one still finds the usual design, not the first one's.
    await handleThemePlanJob(account, { planId: second.id, step: 'publish' }, new Date(Date.now() + 200 * 60_000));
    expect(await headingLive()).toBe('Second');
    await handleThemePlanJob(account, { planId: first.id, step: 'revert' });
    await handleThemePlanJob(account, { planId: second.id, step: 'revert' });
    expect(await headingLive()).toBe(usual);
    const noted = await db.query("SELECT action FROM audit_logs WHERE account_id=$1 AND user_id IS NULL AND metadata->>'plan_id' = ANY($2) ORDER BY action", [account, [first.id, second.id]]);
    expect(noted.rows.map((r) => r.action)).toEqual(['back', 'back', 'live', 'live'].map((e) => `commerce.shop_publish_plan_${e}`));
  });

  it('does nothing for a plan that was cancelled or is over, and lets only admins plan', async () => {
    await write('Never');
    const body = { action: 'schedule', name: 'Off', publishAt: inMinutes(60), revertAt: inMinutes(120), expectedDraftVersion: await version() };
    await expect(runPlanAction(agent, parsePlanAction(body))).rejects.toThrow();
    const [off] = await runPlanAction(admin, parsePlanAction(body));
    await expect(runPlanAction(stranger, parsePlanAction({ action: 'cancel', id: off.id }))).rejects.toMatchObject({ code: 'not_found' });
    await runPlanAction(admin, parsePlanAction({ action: 'cancel', id: off.id }));
    await handleThemePlanJob(account, { planId: off.id, step: 'publish' });
    expect(await headingLive()).toBe('Newest');
    const late = (await runPlanAction(admin, parsePlanAction({ ...body, name: 'Late' }))).find((p) => p.name === 'Late')!;
    await handleThemePlanJob(account, { planId: late.id, step: 'publish' }, new Date(Date.now() + 3 * 3_600_000));
    expect((await getPlans(admin)).find((p) => p.id === late.id)).toMatchObject({ status: 'failed', problem: 'too_late' });
    expect(await headingLive()).toBe('Newest');
    expect(await getPlans(stranger)).toEqual([]);
  });

  it('takes up a plan whose job died, both ways, without publishing twice', async () => {
    const usual = await headingLive();
    await write('Revived');
    const plan = (await runPlanAction(admin, parsePlanAction({
      action: 'schedule', name: 'Revived', publishAt: inMinutes(60), revertAt: inMinutes(120), expectedDraftVersion: await version(),
    }))).find((p) => p.name === 'Revived')!;
    const status = async () => (await getPlans(admin)).find((p) => p.id === plan.id)!.status;
    const key = (step: string) => `shop-plan:${plan.id}:${step}`;
    const die = (step: string) => db.query("UPDATE jobs SET status='failed', attempts=max_attempts WHERE dedupe_key=$1", [key(step)]);
    const job = async (step: string) => (await db.query('SELECT status, attempts, run_at <= now() AS due FROM jobs WHERE dedupe_key=$1', [key(step)])).rows[0];
    const count = async () => (await db.query('SELECT count(*)::int AS n FROM shop_theme_versions WHERE account_id=$1', [account])).rows[0].n;

    // One that is still to come is left alone; one that died goes back to its own time.
    await reviveThemePlanJobs(Date.now(), true);
    expect(await job('publish')).toEqual({ status: 'pending', attempts: 0, due: false });
    await die('publish');
    expect([await status(), await reviveThemePlanJobs(Date.now(), true)]).toEqual(['waiting', 1]);
    expect(await job('publish')).toEqual({ status: 'pending', attempts: 0, due: false });
    await handleThemePlanJob(account, { planId: plan.id, step: 'publish' });
    expect([await headingLive(), await status()]).toEqual(['Revived', 'live']);
    const after = await count();

    // Dead although it had done its work: taken up again, it does nothing.
    await die('publish');
    await die('revert');
    expect(await reviveThemePlanJobs(Date.now(), true)).toBe(2);
    await handleThemePlanJob(account, { planId: plan.id, step: 'publish' });
    expect([await headingLive(), await count()]).toEqual(['Revived', after]);
    await handleThemePlanJob(account, { planId: plan.id, step: 'revert' });
    expect([await headingLive(), await status(), await count()]).toEqual([usual, 'done', after + 1]);
    // At most once an hour.
    await die('revert');
    expect(await reviveThemePlanJobs()).toBe(0);
    expect(await reviveThemePlanJobs(Date.now(), true)).toBe(1);
  });

  describe('a plan that is late', () => {
    const hour = 3_600_000;
    const schedule = async (name: string, from: number, to: number | null = null) => {
      await write(name);
      return (await runPlanAction(admin, parsePlanAction({
        action: 'schedule', name, publishAt: inMinutes(from), revertAt: to && inMinutes(to), expectedDraftVersion: await version(),
      }))).find((p) => p.name === name)!;
    };
    const run = (plan: { id: string }, step: 'publish' | 'revert', at: number) => handleThemePlanJob(account, { planId: plan.id, step }, new Date(at));
    const seen = async (plan: { id: string }) => { const { status, problem } = (await getPlans(admin)).find((p) => p.id === plan.id)!; return { status, problem }; };
    /** Its job died, so many hours after its time. */
    const dead = (plan: { id: string }, step: string, hours: number) => db.query(`UPDATE jobs SET status='failed', attempts=max_attempts, run_at=now(),
      payload=payload || jsonb_build_object('dueAt', now() - make_interval(hours => $2)) WHERE dedupe_key=$1`, [`shop-plan:${plan.id}:${step}`, hours]);

    it('without an end goes live within a day and not after it, but its way back runs however late it is', async () => {
      const usual = await headingLive();
      const stale = await schedule('Stale', 60);
      await run(stale, 'publish', Date.parse(stale.publishAt) + 24 * hour + 1000);
      expect([await headingLive(), await seen(stale)]).toEqual([usual, { status: 'failed', problem: 'too_late' }]);
      const back = await schedule('Back late', 60, 120);
      await run(back, 'publish', Date.parse(back.publishAt));
      expect(await headingLive()).toBe('Back late');
      await run(back, 'revert', Date.parse(back.revertAt!) + 13 * 24 * hour);
      expect([await headingLive(), await seen(back)]).toEqual([usual, { status: 'done', problem: null }]);
      const late = await schedule('Late today', 180);
      await run(late, 'publish', Date.parse(late.publishAt) + 23 * hour);
      expect([await headingLive(), await seen(late)]).toEqual(['Late today', { status: 'done', problem: null }]);
    });

    it('never goes over a later one, and dead ones are taken up in the order of their times', async () => {
      const first = await schedule('Earlier', 300), second = await schedule('Later', 360);
      // The later one died first: the order is that of the plans, not of the failures.
      await dead(second, 'publish', 10);
      await dead(first, 'publish', 20);
      expect(await reviveThemePlanJobs(Date.now(), true)).toBe(2);
      const { rows } = await db.query("SELECT payload->>'planId' AS id FROM jobs WHERE dedupe_key = ANY($1) AND status='pending' AND run_at <= now() ORDER BY run_at, id",
        [[first, second].map((p) => `shop-plan:${p.id}:publish`)]);
      expect(rows.map((r) => r.id)).toEqual([first.id, second.id]);
      // Should the later one still come first, the earlier one leaves it.
      const at = Date.parse(second.publishAt) + hour;
      await run(second, 'publish', at);
      await run(first, 'publish', at);
      expect([await headingLive(), await seen(first), await seen(second)]).toEqual(['Later', { status: 'failed', problem: 'too_late' }, { status: 'done', problem: null }]);
    });

    it('whose job keeps failing is given up after two weeks', async () => {
      const plan = await schedule('Broken', 420);
      await dead(plan, 'publish', 13 * 24);
      expect(await reviveThemePlanJobs(Date.now(), true)).toBe(1);
      await dead(plan, 'publish', 15 * 24);
      expect(await reviveThemePlanJobs(Date.now(), true)).toBe(0);
      await runPlanAction(admin, parsePlanAction({ action: 'cancel', id: plan.id }));
    });
  });

  it('keeps a library picture that only a saved draft or an article shows', async () => {
    const used = () => withTenant({ accountId: account, userId: owner, role: 'owner' }, (tx) => findMediaReferences(tx, account, 'chat-media', 'dr/pic.png'));
    await db.query("UPDATE shop_storefronts SET draft=NULL, document='{}' WHERE account_id=$1", [account]);
    await db.query('DELETE FROM shop_theme_drafts WHERE account_id=$1', [account]);
    expect(await used()).toEqual([]);
    // A version that can be brought back still needs it.
    await db.query("INSERT INTO shop_theme_versions(account_id,number,template,theme,document) VALUES($1,9999,'beauty','{}',$2)", [account, JSON.stringify(doc('Older', picture))]);
    expect(await used()).toEqual(['product']);
    await db.query('DELETE FROM shop_theme_versions WHERE account_id=$1 AND number=9999', [account]);
    await db.query("INSERT INTO shop_theme_drafts(account_id,name,document) VALUES($1,'Parked',$2)", [account, JSON.stringify(doc('Parked', picture))]);
    expect(await used()).toEqual(['product']);
    await db.query('DELETE FROM shop_theme_drafts WHERE account_id=$1', [account]);
    await db.query("INSERT INTO shop_posts(account_id,slug,title,body,image) VALUES($1,'hello','Hello','Text',$2)", [account, `media:${picture}`]);
    expect(await used()).toEqual(['product']);
  });

  it('refuses requests that are not in order', () => {
    for (const body of [null, [], {}, { action: 'save', expectedDraftVersion: 0, name: '  ' }, { action: 'save', expectedDraftVersion: 0, name: 'x'.repeat(61) }, { action: 'load', id: 'x', expectedDraftVersion: 0 },
      { action: 'link', days: 365 }, { action: 'link', days: 1, draftId: 5 }, { action: 'name_version', number: 0 }]) expect(() => parseDraftAction(body)).toThrow();
    for (const body of [{ action: 'cancel' }, { action: 'schedule', publishAt: inMinutes(-1), expectedDraftVersion: 0 }, { action: 'schedule', publishAt: 'tomorrow', expectedDraftVersion: 0 },
      { action: 'schedule', publishAt: inMinutes(60), revertAt: inMinutes(65), expectedDraftVersion: 0 }, { action: 'schedule', publishAt: inMinutes(60 * 24 * 400), expectedDraftVersion: 0 }]) expect(() => parsePlanAction(body)).toThrow();
  });
});
