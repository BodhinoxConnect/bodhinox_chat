// v1.3-g on a real PostgreSQL: saved Polish prompts stay in their workspace, only admins write them, the
// database caps them at ten, and the Polish settings and usage mode are stored.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { readAiSettings, writeAiSettings } from '../settings';
import { createRewritePrompt, deleteRewritePrompt, listRewritePrompts, updateRewritePrompt } from './rewrite-prompts';

const databases = fixtureDatabaseUrls();
const input = { label: 'Remind', instruction: 'As a short reminder' };

describe.skipIf(!databases)('saved Polish prompts (real database)', () => {
  let pair: TenantPair;
  const as = <T>(user: FixtureUser, fn: (tx: TenantTransaction) => Promise<T>) => withTenant(user.context, fn, getPrisma());
  const ctxOf = (user: FixtureUser) => ({ accountId: user.context.accountId, userId: user.userId });
  const create = (user: FixtureUser, over: Partial<typeof input> = {}) => as(user, (tx) => createRewritePrompt(tx, ctxOf(user), { ...input, ...over }));

  beforeAll(async () => { pair = await createTenantPair({ label: 'v13g' }); }, 120000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('forces RLS, and goes with its workspace', async () => {
    const { rows } = await fixtureOwnerPool().query(`SELECT c.relrowsecurity AS on, c.relforcerowsecurity AS forced, f.confdeltype AS on_delete
      FROM pg_class c JOIN pg_constraint f ON f.conrelid=c.oid AND f.contype='f' AND f.confrelid='public.accounts'::regclass
      WHERE c.oid='public.ai_rewrite_prompts'::regclass`);
    expect(rows).toEqual([{ on: true, forced: true, on_delete: 'c' }]);
  });

  it("keeps each workspace's prompts to itself", async () => {
    const { a, b } = pair;
    const made = await create(a.users.admin);
    if (!made.ok) throw new Error('not created');
    expect(await as(b.users.owner, (tx) => listRewritePrompts(tx, a.accountId))).toEqual([]);
    const intruder = { accountId: a.accountId, userId: b.users.owner.userId };
    expect(await as(b.users.owner, (tx) => updateRewritePrompt(tx, intruder, made.prompt.id, input))).toBeNull();
    expect(await as(b.users.owner, (tx) => deleteRewritePrompt(tx, intruder, made.prompt.id))).toBe(false);
    await expect(as(b.users.owner, (tx) => tx.$executeRaw`INSERT INTO ai_rewrite_prompts(account_id, position, label, instruction)
      VALUES(${a.accountId}::uuid, 5, 'x', 'x')`)).rejects.toThrow();
    expect(await as(a.users.agent, (tx) => listRewritePrompts(tx, a.accountId))).toEqual([{ ...input, id: made.prompt.id, position: 0 }]);
  });

  it('lets agents read but not write, and records the real writer', async () => {
    const { admin, agent, owner } = pair.a.users;
    const [prompt] = await as(agent, (tx) => listRewritePrompts(tx, pair.a.accountId));
    await expect(create(agent)).rejects.toThrow();
    expect(await as(agent, (tx) => updateRewritePrompt(tx, ctxOf(agent), prompt.id, input))).toBeNull();
    expect(await as(agent, (tx) => deleteRewritePrompt(tx, ctxOf(agent), prompt.id))).toBe(false);
    await expect(as(admin, (tx) => tx.$executeRaw`UPDATE ai_rewrite_prompts SET updated_by=${owner.userId}::uuid WHERE id=${prompt.id}::uuid`)).rejects.toThrow();
    expect(await as(admin, (tx) => updateRewritePrompt(tx, ctxOf(admin), prompt.id, { label: 'New', instruction: 'Secret text' })))
      .toEqual({ id: prompt.id, position: 0, label: 'New', instruction: 'Secret text' });
    const { rows } = await fixtureOwnerPool().query(`SELECT action, resource_id, metadata FROM audit_logs
      WHERE account_id=$1 AND action LIKE 'ai.rewrite_prompt%' ORDER BY created_at`, [pair.a.accountId]);
    expect(rows).toEqual(['created', 'updated'].map((x) => ({ action: `ai.rewrite_prompt_${x}`, resource_id: prompt.id, metadata: { position: 0 } })));
  });

  it('caps the list at ten and reuses the lowest free place', async () => {
    const { admin } = pair.a.users;
    for (let i = 1; i < 10; i++) expect(await create(admin, { label: `P${i}` })).toMatchObject({ ok: true, prompt: { position: i } });
    expect(await create(admin)).toEqual({ ok: false, code: 'limit' });
    const raw = (position: number) => as(admin, (tx) => tx.$executeRaw`INSERT INTO ai_rewrite_prompts(account_id, position, label, instruction)
      VALUES(${pair.a.accountId}::uuid, ${position}::smallint, 'x', 'x')`);
    await expect(raw(10)).rejects.toThrow();
    await expect(raw(3)).rejects.toThrow();
    const list = await as(admin, (tx) => listRewritePrompts(tx, pair.a.accountId));
    expect(await as(admin, (tx) => deleteRewritePrompt(tx, ctxOf(admin), list[4].id))).toBe(true);
    // Two saves at once: one takes the free place, the other is refused ('conflict' or 'limit'). Never eleven.
    const both = await Promise.all([create(admin), create(admin)]);
    expect(both.filter((r) => r.ok)).toEqual([expect.objectContaining({ prompt: expect.objectContaining({ position: 4 }) })]);
    expect(await as(admin, (tx) => listRewritePrompts(tx, pair.a.accountId))).toHaveLength(10);
  });

  it('stores the switch and the brand tone per workspace', async () => {
    const { a, b } = pair;
    const { admin } = a.users;
    expect(await as(admin, (tx) => readAiSettings(tx, a.accountId))).toMatchObject({ rewrite_enabled: false, rewrite_brand_tone: null });
    await as(admin, (tx) => writeAiSettings(tx, ctxOf(admin), { rewrite_enabled: true, rewrite_brand_tone: 'Warm' }));
    expect(await as(a.users.agent, (tx) => readAiSettings(tx, a.accountId))).toMatchObject({ rewrite_enabled: true, rewrite_brand_tone: 'Warm' });
    expect(await as(b.users.owner, (tx) => readAiSettings(tx, b.accountId))).toMatchObject({ rewrite_enabled: false, rewrite_brand_tone: null });
    await expect(as(admin, (tx) => writeAiSettings(tx, ctxOf(admin), { rewrite_brand_tone: 'x'.repeat(301) }))).rejects.toThrow();
    // Saving another switch keeps the tone.
    await as(admin, (tx) => writeAiSettings(tx, ctxOf(admin), { summaries_enabled: true }));
    expect((await as(admin, (tx) => readAiSettings(tx, a.accountId))).rewrite_brand_tone).toBe('Warm');
  });

  it('accepts the rewrite usage mode and the earlier ones, and still refuses an unknown one', async () => {
    const log = (mode: string) => fixtureOwnerPool().query("INSERT INTO ai_usage_log(account_id,mode,provider,model) VALUES($1,$2,'openai','m')", [pair.a.accountId, mode]);
    for (const mode of ['rewrite', 'embedding', 'translate', 'auto_reply']) await log(mode);
    await expect(log('polish')).rejects.toThrow(/ai_usage_log_mode_check/);
    const { rows } = await fixtureOwnerPool().query(`SELECT convalidated FROM pg_constraint
      WHERE conname IN ('ai_usage_log_mode_check','ai_workspace_settings_rewrite_brand_tone_check')`);
    expect(rows).toEqual([{ convalidated: true }, { convalidated: true }]);
  });
});
