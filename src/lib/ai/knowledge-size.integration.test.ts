// The knowledge base size limit (knowledge_base_bytes) during crawls and on delete, on a real
// PostgreSQL: a crawl stores pages up to the limit, then stops with 'storage_limit', keeps what it
// stored and sends the usage notice; a re-crawl after the limit is raised carries on; two crawls at
// once cannot both pass the limit; deleting a page frees its bytes in the same transaction, so a
// following add fits, and the next run recounts the same figure; another workspace is untouched.
// Isolated test database only.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { knowledgeBaseBytes } from '@/lib/billing/usage';
import type { CrawlFetcher } from './crawler';
import { AI_CRAWL_JOB, createSource, deleteDocument, getSource, handleCrawlSourceJob, recrawlSource } from './knowledge-sources';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const userA = randomUUID(), userB = randomUUID();
const plan = `kbsize_${randomUUID().slice(0, 8)}`;
const adminA: TenantContext = { accountId: A, userId: userA, role: 'admin' };
const adminB: TenantContext = { accountId: B, userId: userB, role: 'admin' };
let owner: pg.Client;

// Each page's text is about 1 KB.
const page = (title: string, word: string, links = '') =>
  `<html><head><title>${title}</title></head><body><main><p>${`${word} `.repeat(200)}</p>${links}</main></body></html>`;
let site: Record<string, string> = {};
const fetcher: CrawlFetcher = async (url) => site[url]
  ? { ok: true, status: 200, contentType: 'text/html', location: null, body: Buffer.from(site[url]) }
  : { ok: true, status: 404, contentType: 'text/html', location: null, body: Buffer.alloc(0) };
const deps = { fetcher, embeddingsKey: { key: 'sk-test', corrupt: false }, ingest: async () => {}, delayMs: 0, sleep: async () => {} };

const setLimit = (bytes: number | null) => owner.query('UPDATE plans SET limits=$2 WHERE id=$1', [plan, JSON.stringify({ knowledge_base_bytes: bytes })]);
const lastJob = async (sourceId: string) => (await owner.query(
  "SELECT payload FROM jobs WHERE type=$1 AND payload->>'sourceId'=$2 ORDER BY created_at DESC, (payload->>'step')::int DESC NULLS LAST LIMIT 1",
  [AI_CRAWL_JOB, sourceId])).rows[0].payload as Record<string, unknown>;
const jobCount = async (sourceId: string) => Number((await owner.query(
  "SELECT count(*) AS n FROM jobs WHERE type=$1 AND payload->>'sourceId'=$2", [AI_CRAWL_JOB, sourceId])).rows[0].n);
const used = (ctx: TenantContext) => withTenant(ctx, (tx) => knowledgeBaseBytes(tx, ctx.accountId));
/** The source's byte_size and what a run's recount would give: the sum of its pages' text. */
const sizes = async (sourceId: string) => (await owner.query(`SELECT s.byte_size::int AS stored,
  (SELECT COALESCE(sum(octet_length(d.content)), 0)::int FROM ai_knowledge_documents d WHERE d.source_id = s.id) AS counted
  FROM ai_knowledge_sources s WHERE s.id=$1`, [sourceId])).rows[0] as { stored: number; counted: number };
/** Runs a source's jobs (first run or a re-crawl) to the end. */
async function crawl(sourceId: string) {
  for (let i = 0; i < 20; i++) {
    const before = await jobCount(sourceId);
    await handleCrawlSourceJob(A, await lastJob(sourceId), deps);
    if (await jobCount(sourceId) === before) return;
  }
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('knowledge base size during crawls and on delete, on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'KB size test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'KB size A',$2),($3,'KB size B',$4)", [A, userA, B, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($3,$4,'admin')", [A, userA, B, userB]);
    // A plan with AI (the knowledge base needs the ai_assistant feature).
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'KB size','{"ai_assistant":true}','{}')`, [plan]);
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$3,'active'),($2,$3,'active')", [A, B, plan]);
  });

  beforeEach(async () => {
    await owner.query('DELETE FROM ai_knowledge_sources WHERE account_id = ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM ai_knowledge_documents WHERE account_id = ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM usage_notices WHERE account_id = ANY($1::uuid[])', [[A, B]]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('stores pages up to the limit, then stops with the status set and the notice sent; a re-crawl after raising the limit carries on', async () => {
    site = {
      'https://kb.example.org/': page('Home', 'home', '<a href="/one">One</a> <a href="/two">Two</a> <a href="/three">Three</a>'),
      'https://kb.example.org/one': page('One', 'alpha'),
      'https://kb.example.org/two': page('Two', 'bravo'),
      'https://kb.example.org/three': page('Three', 'delta'),
    };
    await setLimit(2500); // about two pages
    const source = await createSource(adminA, { kind: 'website', url: 'https://kb.example.org/' });
    await crawl(source.id);

    let found = await getSource(adminA, source.id);
    expect(found?.source).toMatchObject({ status: 'ready', error: 'storage_limit', pages_indexed: 2 });
    expect(await used(adminA)).toBeLessThanOrEqual(2500);
    const after = await sizes(source.id);
    expect(after.stored).toBe(after.counted);
    // The run ended: no continuation is left to re-crawl forever.
    const jobs = await jobCount(source.id);
    await expect(handleCrawlSourceJob(A, await lastJob(source.id), deps)).resolves.toBeUndefined();
    expect(await jobCount(source.id)).toBe(jobs);
    expect((await owner.query("SELECT threshold FROM usage_notices WHERE account_id=$1 AND limit_key='knowledge_base_bytes' ORDER BY threshold DESC LIMIT 1", [A]))
      .rows[0]?.threshold).toBe(100);

    // A re-crawl while still full keeps every stored page and still cannot grow.
    await recrawlSource(adminA, source.id);
    await crawl(source.id);
    found = await getSource(adminA, source.id);
    expect(found?.source).toMatchObject({ status: 'ready', error: 'storage_limit', pages_indexed: 2 });

    await setLimit(10_000);
    await recrawlSource(adminA, source.id);
    await crawl(source.id);
    found = await getSource(adminA, source.id);
    expect(found?.source).toMatchObject({ status: 'ready', error: null, pages_indexed: 4 });
    const full = await sizes(source.id);
    expect(full.stored).toBe(full.counted);
    expect(await used(adminA)).toBe(full.counted);
  });

  it('lets only one of two concurrent crawls store a page that fits only once', async () => {
    site = {
      'https://one.example.org/': page('One', 'first'),
      'https://two.example.org/': page('Two', 'second'),
    };
    await setLimit(1500); // one page
    const first = await createSource(adminA, { kind: 'website', url: 'https://one.example.org/' });
    const second = await createSource(adminA, { kind: 'website', url: 'https://two.example.org/' });
    await Promise.all([crawl(first.id), crawl(second.id)]);
    const statuses = [(await getSource(adminA, first.id))!.source, (await getSource(adminA, second.id))!.source];
    expect(statuses.map((s) => s.pages_indexed).sort()).toEqual([0, 1]);
    expect(statuses.find((s) => s.pages_indexed === 0)).toMatchObject({ status: 'failed', error: 'storage_limit' });
    expect(await used(adminA)).toBeLessThanOrEqual(1500);
  });

  it('frees a deleted page at once, so a following add fits; the next run counts the same; other workspaces are untouched', async () => {
    site = {
      'https://del.example.org/': page('Home', 'home', '<a href="/one">One</a>'),
      'https://del.example.org/one': page('One', 'alpha'),
    };
    await setLimit(null);
    const source = await createSource(adminA, { kind: 'website', url: 'https://del.example.org/' });
    await crawl(source.id);
    const total = await used(adminA);
    await setLimit(total); // exactly full
    const text = 'x'.repeat(500);
    await expect(createSource(adminA, { kind: 'text', title: 'Note', content: text })).rejects.toBeInstanceOf(PlanLimitError);

    await createSource(adminB, { kind: 'text', title: 'B note', content: 'b'.repeat(300) });
    const usedB = await used(adminB);
    const pages = (await getSource(adminA, source.id))!.pages;
    // Another workspace cannot delete A's page.
    expect(await deleteDocument(adminB, pages[0].id)).toBe(false);
    expect(await deleteDocument({ ...adminA, role: 'agent' }, pages[0].id).catch((e) => e.code)).toBe('forbidden');

    expect(await deleteDocument(adminA, pages[0].id)).toBe(true);
    const afterDelete = await sizes(source.id);
    expect(afterDelete.stored).toBe(afterDelete.counted);
    expect(await used(adminA)).toBe(afterDelete.counted);
    expect(await used(adminA)).toBeLessThanOrEqual(total - 500);
    await createSource(adminA, { kind: 'text', title: 'Note', content: text });
    expect(await used(adminB)).toBe(usedB);

    // A later run recounts the same figure for the page left (no double subtraction).
    await setLimit(null);
    site = { 'https://del.example.org/': page('Home', 'home') };
    await recrawlSource(adminA, source.id);
    await crawl(source.id);
    const recounted = await sizes(source.id);
    expect(recounted.stored).toBe(recounted.counted);
    expect(recounted.stored).toBeGreaterThan(0);
  });
});
