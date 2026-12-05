// Knowledge embeddings on the platform key (managed AI PR 4, migration 20270111000000_embedding_model) on a
// real PostgreSQL. The provider is a stubbed fetch that records which key and model each call used.
//   - the backfill marks only vectored chunks, one workspace at a time, and moves nothing between workspaces
//   - transition: a workspace's own stored key is used only while the platform has no embedding key; then
//     the platform key, never the workspace's; workspace B never gets A's key
//   - after a model change search still answers, by keywords, until the re-index has run
//   - a platform key failure degrades to keyword search, never an error
//   - the console save queues one re-index job per affected workspace (once per save), and a replayed job
//     embeds each document once; a job for a superseded model does nothing
//   - the tenant and worker roles cannot call the console's re-index functions
// Isolated test database only.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { clearPlatformAiCache, savePlatformAiSettings } from '@/lib/platform/ai';
import { encrypt } from '@/lib/whatsapp/encryption';
import type { PlatformAdmin } from '@/types/platform';
import { loadEmbeddingRuntime } from './embedding-runtime';
import { handleEmbeddingReindexJob } from './embedding-reindex';
import { ingestDocument, retrieveKnowledge, retrieveKnowledgeScored } from './knowledge';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID();
const plan = `embed_${randomUUID().slice(0, 8)}`;
const tag = randomUUID().slice(0, 8);
const KEY_A = `sk-workspace-a-${tag}`;
const PLATFORM_KEY = `sk-platform-${tag}-P001`;
const ops: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `embed-ops-${tag}@bodhinox.test`, role: 'super_admin',
  owner: true, accountId: randomUUID() };
let owner: pg.Client;

// ---------------------------------------------------------------- stubbed provider

type Call = { key: string; model: string; inputs: string[] };
let calls: Call[] = [];
let refused = new Set<string>();
const vector = (hot: number) => Array.from({ length: 1536 }, (_, i) => (i === hot ? 1 : 0));
function stubProvider() {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { headers: Record<string, string>; body: string }) => {
    const key = init.headers.Authorization.replace(/^Bearer /, '');
    const body = JSON.parse(init.body) as { model: string; input: string[] };
    calls.push({ key, model: body.model, inputs: body.input });
    if (refused.has(key)) return new Response(JSON.stringify({ error: { message: 'Incorrect API key' } }), { status: 401 });
    return new Response(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: vector(0) })), usage: { total_tokens: 5 } }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  }));
}

// ---------------------------------------------------------------- data helpers

const dbFor = (accountId: string) => createAdminClient({ accountId, role: 'owner' });
const literal = (v: number[]) => `[${v.join(',')}]`;
async function seedDoc(accountId: string, title: string, content: string, model: string | null, vectored = true): Promise<string> {
  const doc = (await owner.query<{ id: string }>(
    'INSERT INTO ai_knowledge_documents(account_id, title, content) VALUES ($1, $2, $3) RETURNING id::text', [accountId, title, content])).rows[0];
  await owner.query('INSERT INTO ai_knowledge_chunks(account_id, document_id, chunk_index, content, embedding, embedding_model) VALUES ($1, $2, 0, $3, $4::vector, $5)',
    [accountId, doc.id, content, vectored ? literal(vector(0)) : null, model]);
  return doc.id;
}
const chunks = async (accountId: string) => (await owner.query<{ document_id: string; embedding_model: string | null; vectored: boolean }>(
  'SELECT document_id::text, embedding_model, embedding IS NOT NULL AS vectored FROM ai_knowledge_chunks WHERE account_id=$1 ORDER BY document_id, chunk_index',
  [accountId])).rows;
const usage = async (accountId: string) => (await owner.query<{ key_source: string; model: string }>(
  "SELECT key_source, model FROM ai_usage_log WHERE account_id=$1 AND mode='embedding' ORDER BY created_at", [accountId])).rows;
const jobs = async (accountId: string) => (await owner.query<{ payload: Record<string, unknown>; dedupe_key: string; run_at: Date }>(
  "SELECT payload, dedupe_key, run_at FROM jobs WHERE type='ai.embedding_reindex' AND tenant_id=$1 ORDER BY created_at", [accountId])).rows;
async function setPlatform(model: string | null): Promise<void> {
  await owner.query('DELETE FROM platform_ai_settings');
  if (model) {
    await owner.query(`INSERT INTO platform_ai_settings(kind, provider, model, api_key, key_hint, status, key_changed_at, updated_by)
      VALUES ('embedding', 'openai', $1, $2, 'P001', 'active', now(), $3)`, [model, encrypt(PLATFORM_KEY), ops.email]);
  }
  clearPlatformAiCache();
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !platformUrl)('knowledge embeddings on the platform key', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Embed test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Embed A',$2),($3,'Embed B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO plans(id,name,features,limits) VALUES($1,'Embed','{"ai_assistant":true}','{"ai_messages":100}')`, [plan]);
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$3,'active'),($2,$3,'active')", [A, B, plan]);
    // A saved its own embeddings key before managed embeddings; B never did. The AI master switch is off for both.
    await owner.query(`INSERT INTO ai_configs(account_id, provider, model, api_key, is_active, embeddings_api_key)
      VALUES ($1, 'openai', 'gpt-x', $2, false, $3), ($4, 'openai', 'gpt-x', $2, false, NULL)`, [A, encrypt('sk-chat-unused'), encrypt(KEY_A), B]);
  });

  beforeEach(async () => {
    calls = [];
    refused = new Set();
    stubProvider();
    for (const table of ['ai_knowledge_documents', 'ai_usage_log']) await owner.query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[A, B]]);
    await owner.query("DELETE FROM jobs WHERE type='ai.embedding_reindex' AND tenant_id = ANY($1::uuid[])", [[A, B]]);
    await setPlatform(null);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM platform_ai_settings');
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      // The model-change save may also have queued re-index jobs for other test workspaces' vectors.
      await owner.query("DELETE FROM jobs WHERE type='ai.embedding_reindex'");
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.query('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    clearPlatformAiCache();
    await disconnectDatabases();
  });

  it('backfills only vectored chunks, workspace by workspace, and moves nothing between workspaces', async () => {
    const a1 = await seedDoc(A, 'A vectored', 'Alpha returns take five days.', null);
    const a2 = await seedDoc(A, 'A keywords', 'Alpha opening hours.', null, false);
    const b1 = await seedDoc(B, 'B vectored', 'Beta shipping is free.', null);
    const sql = readFileSync(resolve('prisma/migrations/20270111000000_embedding_model/migration.sql'), 'utf8');
    const backfill = sql.slice(sql.indexOf('-- Backfill'), sql.indexOf('CREATE FUNCTION match_ai_knowledge_semantic_v3'));
    expect(backfill).toMatch(/WHERE account_id = a AND embedding IS NOT NULL AND embedding_model IS NULL/);
    await owner.query(backfill);
    expect(await chunks(A)).toEqual(expect.arrayContaining([
      { document_id: a1, embedding_model: 'text-embedding-3-small', vectored: true },
      { document_id: a2, embedding_model: null, vectored: false },
    ]));
    expect(await chunks(B)).toEqual([{ document_id: b1, embedding_model: 'text-embedding-3-small', vectored: true }]);
    const crossed = await owner.query('SELECT count(*)::int AS n FROM ai_knowledge_chunks c JOIN ai_knowledge_documents d ON d.id=c.document_id WHERE c.account_id <> d.account_id');
    expect(crossed.rows[0].n).toBe(0);
  });

  it("uses a workspace's own key only while the platform has none; then only the platform key", async () => {
    await seedDoc(A, 'Returns', 'Returns take five days from delivery.', 'text-embedding-3-small');
    const { runtime } = await loadEmbeddingRuntime(dbFor(A), A);
    expect(runtime).toMatchObject({ keySource: 'workspace', model: 'text-embedding-3-small' });
    expect(await retrieveKnowledge(dbFor(A), A, { embedding: runtime }, 'returns', 3)).toEqual(['Returns take five days from delivery.']);
    expect(calls.map((c) => c.key)).toEqual([KEY_A]);
    expect(await usage(A)).toEqual([{ key_source: 'workspace', model: 'text-embedding-3-small' }]);

    await setPlatform('text-embedding-3-small');
    calls = [];
    const now = await loadEmbeddingRuntime(dbFor(A), A);
    expect(now.runtime).toMatchObject({ keySource: 'platform', apiKey: PLATFORM_KEY });
    // Through the AiConfig path too (the workspace key is only a fallback): the master switch is off and no workspace key is used.
    expect(await retrieveKnowledge(dbFor(A), A, { embeddingsApiKey: KEY_A }, 'returns', 3)).toEqual(['Returns take five days from delivery.']);
    await ingestDocument(dbFor(A), A, { embeddingsApiKey: null }, (await seedDoc(A, 'Hours', 'Open nine to five.', null, false)), 'Open nine to five.');
    expect(calls.map((c) => c.key)).toEqual([PLATFORM_KEY, PLATFORM_KEY]);
    expect((await usage(A)).slice(1)).toEqual([{ key_source: 'platform', model: 'text-embedding-3-small' },
      { key_source: 'platform', model: 'text-embedding-3-small' }]);
  });

  it("never gives workspace B workspace A's key", async () => {
    await seedDoc(B, 'B doc', 'Beta delivery is free in Pune.', null, false);
    expect(await loadEmbeddingRuntime(dbFor(B), B)).toEqual({ runtime: null, corrupt: false });
    expect(await retrieveKnowledge(dbFor(B), B, { embeddingsApiKey: null }, 'delivery Pune')).toEqual(['Beta delivery is free in Pune.']);
    await ingestDocument(dbFor(B), B, { embeddingsApiKey: null }, (await seedDoc(B, 'B2', 'x', null, false)), 'Beta has a shop.');
    expect(calls).toEqual([]);
    // B's tenant-scoped client cannot read A's key, even when asked for A.
    const { data } = await dbFor(B).from('ai_configs').select('embeddings_api_key').eq('account_id', A).maybeSingle();
    expect(data).toBeNull();
  });

  it('keeps search working on keywords after a model change, until the re-index has run', async () => {
    await seedDoc(A, 'Returns', 'Returns take five days from delivery.', 'text-embedding-3-small');
    await setPlatform('acme-embed-2');
    const out = await retrieveKnowledgeScored(dbFor(A), A, { embeddingsApiKey: null }, 'returns delivery', 3);
    expect(out.chunks.map((c) => c.content)).toEqual(['Returns take five days from delivery.']);
    expect(out.chunks[0].distance).toBeUndefined();
    expect(out.chunks[0].rank).toEqual(expect.any(Number));
    expect(calls.map((c) => c.model)).toEqual(['acme-embed-2']);

    // Same model: the stored vector is used again.
    await setPlatform('text-embedding-3-small');
    const semantic = await retrieveKnowledgeScored(dbFor(A), A, { embeddingsApiKey: null }, 'returns delivery', 3);
    expect(semantic.chunks[0].distance).toEqual(expect.any(Number));
  });

  it('degrades to keyword search when the platform key fails, and does not try the workspace key', async () => {
    await seedDoc(A, 'Returns', 'Returns take five days from delivery.', 'text-embedding-3-small');
    await setPlatform('text-embedding-3-small');
    refused.add(PLATFORM_KEY);
    expect(await retrieveKnowledge(dbFor(A), A, { embeddingsApiKey: KEY_A }, 'returns delivery', 3)).toEqual(['Returns take five days from delivery.']);
    expect(calls.map((c) => c.key)).toEqual([PLATFORM_KEY]);
  });

  it('queues one re-index job per affected workspace with the save; a replayed job embeds each document once', async () => {
    const docs = [await seedDoc(A, 'One', 'Returns take five days.', 'text-embedding-3-small'),
      await seedDoc(A, 'Two', 'Delivery is free over 500.', 'text-embedding-3-small'),
      await seedDoc(A, 'Three', 'Open nine to five.', null, false)];
    await seedDoc(B, 'B', 'Beta already on the new model.', 'acme-embed-2');
    const saved = await savePlatformAiSettings(ops, { kind: 'embedding', provider: 'openai', model: 'acme-embed-2', baseUrl: null, apiKey: PLATFORM_KEY,
      status: 'active', keepPreviousHours: 0, reason: 'Moving to the new embedding model' });
    expect(saved.reindexQueued).toBeGreaterThanOrEqual(1);
    const [job, ...more] = await jobs(A);
    expect(more).toEqual([]);
    expect(await jobs(B)).toEqual([]);
    expect(job.payload).toMatchObject({ model: 'acme-embed-2', step: 0 });
    expect(job.run_at.getTime()).toBeGreaterThan(Date.now() + 60_000);
    const audit = await owner.query("SELECT detail FROM platform_audit_log WHERE admin_email=$1 AND action='ai_settings.reindex_queued'", [ops.email]);
    expect(audit.rows[0].detail).toMatchObject({ model: 'acme-embed-2' });
    expect(JSON.stringify(audit.rows)).not.toContain(PLATFORM_KEY);

    // A replayed queue call for the same save adds nothing.
    await owner.query('SELECT crm_platform_embedding_reindex_queue($1, $2)', [ops.email, 'replay of the same save']);
    expect(await jobs(A)).toHaveLength(1);

    await handleEmbeddingReindexJob(A, job.payload);
    expect(calls.filter((c) => c.key === PLATFORM_KEY && c.model === 'acme-embed-2')).toHaveLength(3);
    expect((await chunks(A)).map((c) => [c.embedding_model, c.vectored])).toEqual(docs.map(() => ['acme-embed-2', true]));
    await handleEmbeddingReindexJob(A, job.payload);
    expect(calls).toHaveLength(3);
    expect(await usage(A)).toHaveLength(3);
    expect((await usage(A)).every((u) => u.key_source === 'platform')).toBe(true);

    // Semantic search answers again with the new model.
    const out = await retrieveKnowledgeScored(dbFor(A), A, { embeddingsApiKey: null }, 'returns', 3);
    expect(out.chunks.some((c) => typeof c.distance === 'number')).toBe(true);
  });

  it('a job for a model that is no longer current does nothing', async () => {
    await seedDoc(A, 'One', 'Returns take five days.', 'text-embedding-3-small');
    await setPlatform('acme-embed-3');
    await handleEmbeddingReindexJob(A, { model: 'acme-embed-2', generation: '1', step: 0 });
    expect(calls).toEqual([]);
    expect((await chunks(A))[0].embedding_model).toBe('text-embedding-3-small');
    await expect(handleEmbeddingReindexJob(A, { model: 'acme embed', generation: '1', step: 0 })).rejects.toThrow(/payload/);
  });

  it('keeps the console re-index functions away from the tenant and worker roles', async () => {
    for (const client of [getPrisma(), getWorkerPrisma()]) {
      await expect(client.$queryRaw`SELECT crm_platform_embedding_reindex_count('acme-embed-2')`).rejects.toThrow(/permission denied/i);
      await expect(client.$queryRaw`SELECT crm_platform_embedding_reindex_queue('x@y.z', 'reason text here')`).rejects.toThrow(/permission denied/i);
    }
  });
});
