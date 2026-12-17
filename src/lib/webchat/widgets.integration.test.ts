// V1.2 website chat, wave 1, on PostgreSQL: the web_widgets admin library inside withTenant (audit,
// plan gates, duplicate names, soft delete), tenancy and role refusals by RLS and column grants, the
// worker-only web_visitors / web_chat_sessions, the table CHECKs, the widened conversation channel
// check, the per-(contact, widget) index, export and workspace deletion, and the plan keys.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { dataError } from '@/lib/data/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { FEATURES } from '@/lib/billing/entitlements-catalogue';
import { prepareLibraryDelete } from '@/lib/inbox/media-library';
import type { ExportSink } from '@/lib/account/export';
import { buildWorkspaceExport } from '@/lib/jobs/workspace-export';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool,
  type TenantFixture,
} from '@/test/tenancy/fixtures';
import { DEFAULT_APPEARANCE, parseAppearance, type WidgetAppearance } from './appearance';
import { DEFAULT_DISPLAY_RULES, type DisplayRules } from './display-rules';
import { createWidget, deleteWidget, duplicateWidget, getWidget, listWidgets, updateWidget, WebchatError } from './widgets';

const databases = fixtureDatabaseUrls();
const pool = () => fixtureOwnerPool();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await pool().query(sql, values)).rows as T[];

let a: TenantFixture, b: TenantFixture, noise: TenantFixture;
const plan = `wc_${randomUUID().slice(0, 8)}`;

const ctx = (t: TenantFixture, role: 'owner' | 'admin' | 'agent' | 'viewer' = 'admin'): TenantContext => t.users[role].context;
const who = (t: TenantFixture) => ({ accountId: t.accountId, userId: t.users.admin.userId });
const worker = (t: TenantFixture): TenantContext => ({ accountId: t.accountId });
const code = (p: Promise<unknown>) => p.then(() => 'ok', (error: unknown) =>
  error instanceof WebchatError ? error.code : error instanceof PlanLimitError ? 'plan_limit' : dataError(error).code ?? 'error');
const ownerCode = (sql: string, values: unknown[]) => pool().query(sql, values).then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
const key = () => `wk_${randomBytes(18).toString('base64url')}`;
const hash = () => randomBytes(32).toString('hex');

async function override(t: TenantFixture, features: Record<string, boolean>, limits: Record<string, number | null> = {}) {
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, $2::jsonb, $3::jsonb, 'web chat test', 'ops@bodhinox.test')
    ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features, limits = EXCLUDED.limits`,
  [t.accountId, JSON.stringify(features), JSON.stringify(limits)]);
}
const ownerWidget = async (t: TenantFixture, name: string) =>
  (await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3) RETURNING id', [t.accountId, name, key()]))[0].id;
const ownerVisitor = async (t: TenantFixture, widget: string) =>
  (await q<{ id: string }>('INSERT INTO web_visitors(account_id,web_widget_id,token_hash) VALUES($1,$2,$3) RETURNING id', [t.accountId, widget, hash()]))[0].id;

function memorySink() {
  const chunks: Buffer[] = [];
  const sink: ExportSink = {
    async write(chunk) { chunks.push(Buffer.from(chunk)); },
    async finish() { return chunks.reduce((n, c) => n + c.byteLength, 0); },
    async abort() {},
  };
  return { sink, chunks };
}
async function unzip(zip: Buffer): Promise<Map<string, string>> {
  const { inflateRawSync } = await import('node:zlib');
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(eocd + 16);
  const out = new Map<string, string>();
  for (let i = 0, n = zip.readUInt16LE(eocd + 10); i < n; i++) {
    const compressed = zip.readUInt32LE(at + 20), nameLength = zip.readUInt16LE(at + 28), offset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    out.set(name, inflateRawSync(zip.subarray(start, start + compressed)).toString('utf8'));
    at += 46 + nameLength;
  }
  return out;
}

describe.skipIf(!databases)('website chat foundation on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    ({ a, b, noise } = await createTenantPair({ label: 'webchat', noise: true }) as { a: TenantFixture; b: TenantFixture; noise: TenantFixture });
    await override(a, { web_chat: true });
    await override(b, { web_chat: true });
  });

  afterAll(async () => {
    if (databases) {
      await cleanupTenants([a?.accountId, b?.accountId, noise?.accountId].filter(Boolean) as string[]);
      await q('DELETE FROM plan_versions WHERE plan_id=$1', [plan]).catch(() => undefined);
      await q('DELETE FROM plans WHERE id=$1', [plan]).catch(() => undefined);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('lets an admin create, list, rename, disable and soft-delete a widget, with one field-names-only audit row each', async () => {
    const created = await withTenant(ctx(a), (tx) => createWidget(tx, who(a), { name: 'Main site', allowed_domains: ['example.com'] }));
    expect(created).toMatchObject({ name: 'Main site', enabled: true, allowed_domains: ['example.com'], settings: {}, appearance: {} });
    expect(created.public_key).toMatch(/^wk_[A-Za-z0-9_-]{24}$/);
    expect((await withTenant(ctx(a), (tx) => listWidgets(tx, a.accountId))).map((w) => w.id)).toContain(created.id);
    const renamed = await withTenant(ctx(a), (tx) => updateWidget(tx, who(a), created.id, { name: 'Shop', allowed_domains: ['*.example.com'] }));
    expect(renamed).toMatchObject({ name: 'Shop', allowed_domains: ['*.example.com'] });
    // Switching it off needs no plan feature.
    await override(a, { web_chat: false });
    expect((await withTenant(ctx(a), (tx) => updateWidget(tx, who(a), created.id, { enabled: false }))).enabled).toBe(false);
    expect(await code(withTenant(ctx(a), (tx) => updateWidget(tx, who(a), created.id, { name: 'Again' })))).toBe('plan_limit');
    await withTenant(ctx(a), (tx) => deleteWidget(tx, who(a), created.id));
    await override(a, { web_chat: true });
    expect(await code(withTenant(ctx(a), (tx) => getWidget(tx, a.accountId, created.id)))).toBe('not_found');
    expect((await withTenant(ctx(a), (tx) => listWidgets(tx, a.accountId))).map((w) => w.id)).not.toContain(created.id);
    expect((await q<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM web_widgets WHERE id=$1', [created.id]))[0].deleted).toBe(true);

    const audit = await q<{ action: string; user_id: string; metadata: Record<string, unknown> }>(
      "SELECT action, user_id::text, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 ORDER BY created_at, action", [a.accountId, created.id]);
    expect(audit.map((row) => row.action)).toEqual(['webchat.widget_created', 'webchat.widget_updated', 'webchat.widget_updated', 'webchat.widget_deleted']);
    expect(audit.every((row) => row.user_id === a.users.admin.userId)).toBe(true);
    expect(audit[1].metadata).toEqual({ fields: ['name', 'allowed_domains'], enabled: true });
    expect(audit[2].metadata).toEqual({ fields: ['enabled'], enabled: false });
    expect(JSON.stringify(audit)).not.toMatch(/example\.com|Shop|Main site/);
  });

  it('keeps workspaces apart: A never reads, updates or deletes B\'s widget, and the app role sees none of B\'s rows', async () => {
    const mine = await withTenant(ctx(b), (tx) => createWidget(tx, who(b), { name: 'B site', allowed_domains: [] }));
    expect(await code(withTenant(ctx(a), (tx) => getWidget(tx, a.accountId, mine.id)))).toBe('not_found');
    expect(await code(withTenant(ctx(a), (tx) => updateWidget(tx, who(a), mine.id, { name: 'Taken' })))).toBe('not_found');
    expect(await code(withTenant(ctx(a), (tx) => deleteWidget(tx, who(a), mine.id)))).toBe('not_found');
    // Asking for B's id under A's tenant setting finds nothing either.
    expect(await code(withTenant(ctx(a), (tx) => getWidget(tx, b.accountId, mine.id)))).toBe('not_found');
    const fromA = await withTenant(ctx(a), (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM web_widgets WHERE account_id=${b.accountId}::uuid`);
    expect(fromA[0].n).toBe(0);
    const updated = await withTenant(ctx(a), (tx) => tx.$executeRaw`UPDATE web_widgets SET name='hijack' WHERE id=${mine.id}::uuid`);
    expect(updated).toBe(0);
    expect((await withTenant(ctx(b), (tx) => listWidgets(tx, b.accountId))).map((w) => w.name)).toEqual(['B site']);
    expect((await withTenant(ctx(a), (tx) => listWidgets(tx, a.accountId))).some((w) => w.id === mine.id)).toBe(false);
  });

  it('refuses agents and viewers by RLS, and never lets the app role change public_key or account_id or hard-delete', async () => {
    const id = await ownerWidget(a, `Roles ${randomUUID().slice(0, 6)}`);
    for (const role of ['agent', 'viewer'] as const) {
      expect(await code(withTenant(ctx(a, role), (tx) => tx.$executeRaw`INSERT INTO web_widgets(account_id,name,public_key)
        VALUES(${a.accountId}::uuid, ${`By ${role}`}, ${key()})`)), role).toBe('42501');
      expect(await withTenant(ctx(a, role), (tx) => tx.$executeRaw`UPDATE web_widgets SET name='by role' WHERE id=${id}::uuid`), role).toBe(0);
      expect(await code(withTenant(ctx(a, role), (tx) => createWidget(tx, { accountId: a.accountId, userId: a.users[role].userId },
        { name: `Lib ${role}`, allowed_domains: [] }))), role).toBe('42501');
    }
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`UPDATE web_widgets SET public_key=${key()} WHERE id=${id}::uuid`))).toBe('42501');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`UPDATE web_widgets SET account_id=${b.accountId}::uuid WHERE id=${id}::uuid`))).toBe('42501');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`DELETE FROM web_widgets WHERE id=${id}::uuid`))).toBe('42501');
    expect((await q<{ name: string }>('SELECT name FROM web_widgets WHERE id=$1', [id]))[0].name).toMatch(/^Roles /);
  });

  it('keeps web_visitors and web_chat_sessions worker-written and token_hash worker-only, per tenant', async () => {
    const widgetA = await ownerWidget(a, `Visitors ${randomUUID().slice(0, 6)}`);
    const widgetB = await ownerWidget(b, `Visitors ${randomUUID().slice(0, 6)}`);
    const visitorB = await ownerVisitor(b, widgetB);
    // The app role: no writes, no token_hash.
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`INSERT INTO web_visitors(account_id,web_widget_id,token_hash)
      VALUES(${a.accountId}::uuid, ${widgetA}::uuid, ${hash()})`))).toBe('42501');
    expect(await code(withTenant(ctx(a), (tx) => tx.$queryRaw`SELECT token_hash FROM web_visitors LIMIT 1`))).toBe('42501');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`UPDATE web_visitors SET last_seen_at=now()`))).toBe('42501');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`DELETE FROM web_visitors`))).toBe('42501');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`INSERT INTO web_chat_sessions(account_id,web_widget_id,web_visitor_id)
      VALUES(${b.accountId}::uuid, ${widgetB}::uuid, ${visitorB}::uuid)`))).toBe('42501');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`UPDATE web_chat_sessions SET became_lead=true`))).toBe('42501');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`DELETE FROM web_chat_sessions`))).toBe('42501');

    // The worker role writes and reads only under its own tenant setting.
    const db = getWorkerPrisma();
    const visitorA = await withTenant(worker(a), async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO web_visitors(account_id,web_widget_id,token_hash)
        VALUES(${a.accountId}::uuid, ${widgetA}::uuid, ${hash()}) RETURNING id::text`;
      await tx.$executeRaw`INSERT INTO web_chat_sessions(account_id,web_widget_id,web_visitor_id,page_url,device,country)
        VALUES(${a.accountId}::uuid, ${widgetA}::uuid, ${row.id}::uuid, 'https://example.com/pricing', 'mobile', 'IN')`;
      return row.id;
    }, db);
    expect(await code(withTenant(worker(a), (tx) => tx.$executeRaw`INSERT INTO web_visitors(account_id,web_widget_id,token_hash)
      VALUES(${b.accountId}::uuid, ${widgetB}::uuid, ${hash()})`, db))).toBe('42501');
    const seenByA = await withTenant(worker(a), (tx) => tx.$queryRaw<{ id: string; token_hash: string }[]>`SELECT id::text, token_hash FROM web_visitors`, db);
    expect(seenByA.map((row) => row.id)).toEqual([visitorA]);
    expect(seenByA[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await withTenant(worker(a), (tx) => tx.$executeRaw`UPDATE web_visitors SET last_seen_at=now() WHERE id=${visitorB}::uuid`, db)).toBe(0);
    const sessionsOfB = await withTenant(worker(b), (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM web_chat_sessions`, db);
    expect(sessionsOfB[0].n).toBe(0);
    // The app role reads its own visitor without token_hash.
    const app = await withTenant(ctx(a, 'viewer'), (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM web_visitors`);
    expect(app.map((row) => row.id)).toEqual([visitorA]);
  });

  it('needs the web_chat feature and room under web_widgets; a deleted widget frees its slot; a race at the limit makes exactly one', async () => {
    await override(a, { web_chat: false });
    expect(await code(withTenant(ctx(a), (tx) => createWidget(tx, who(a), { name: 'No plan', allowed_domains: [] })))).toBe('plan_limit');
    await q("UPDATE web_widgets SET deleted_at=now() WHERE account_id=$1 AND deleted_at IS NULL", [a.accountId]);
    await override(a, { web_chat: true }, { web_widgets: 1 });
    const first = await withTenant(ctx(a), (tx) => createWidget(tx, who(a), { name: 'Only one', allowed_domains: [] }));
    expect(await code(withTenant(ctx(a), (tx) => createWidget(tx, who(a), { name: 'Second', allowed_domains: [] })))).toBe('plan_limit');
    await withTenant(ctx(a), (tx) => deleteWidget(tx, who(a), first.id));
    const results = await Promise.all(['Race 1', 'Race 2'].map((name) =>
      code(withTenant(ctx(a), (tx) => createWidget(tx, who(a), { name, allowed_domains: [] })))));
    expect(results.sort()).toEqual(['ok', 'plan_limit']);
    expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM web_widgets WHERE account_id=$1 AND deleted_at IS NULL', [a.accountId]))[0].n).toBe(1);
    const [usage] = await q<{ v: string }>("SELECT crm_platform_usage_value($1,'web_widgets')::text AS v", [a.accountId]);
    expect(usage.v).toBe('1');
    await override(a, { web_chat: true });
  });

  it('refuses a duplicate name case-insensitively, and frees the name on delete', async () => {
    const one = await withTenant(ctx(b), (tx) => createWidget(tx, who(b), { name: 'Help Desk', allowed_domains: [] }));
    expect(await code(withTenant(ctx(b), (tx) => createWidget(tx, who(b), { name: 'help desk', allowed_domains: [] })))).toBe('duplicate_name');
    const two = await withTenant(ctx(b), (tx) => createWidget(tx, who(b), { name: 'Other', allowed_domains: [] }));
    expect(await code(withTenant(ctx(b), (tx) => updateWidget(tx, who(b), two.id, { name: 'HELP DESK' })))).toBe('duplicate_name');
    await withTenant(ctx(b), (tx) => deleteWidget(tx, who(b), one.id));
    expect(await code(withTenant(ctx(b), (tx) => createWidget(tx, who(b), { name: 'Help desk', allowed_domains: [] })))).toBe('ok');
    // Another workspace may use the same name.
    expect(await code(withTenant(ctx(a), (tx) => createWidget(tx, who(a), { name: 'Help Desk', allowed_domains: [] })))).not.toBe('duplicate_name');
  });

  it('rejects malformed rows in the database', async () => {
    const insert = (column: string, value: unknown) =>
      ownerCode(`INSERT INTO web_widgets(account_id,name,public_key,${column}) VALUES($1,$2,$3,$4)`,
        [a.accountId, `Check ${randomUUID().slice(0, 8)}`, key(), value]);
    expect(await ownerCode('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3)', [a.accountId, 'Bad key', 'wk_short'])).toBe('23514');
    expect(await insert('allowed_domains', Array.from({ length: 21 }, (_, i) => `d${i}.example.com`))).toBe('23514');
    expect(await insert('allowed_domains', ['example.com/path'])).toBe('23514');
    expect(await insert('appearance', '[]')).toBe('23514');
    expect(await insert('allowed_domains', ['example.com', '*.example.org'])).toBe('ok');
    const widget = await ownerWidget(a, `Checks ${randomUUID().slice(0, 6)}`);
    expect(await ownerCode('INSERT INTO web_visitors(account_id,web_widget_id,token_hash) VALUES($1,$2,$3)', [a.accountId, widget, 'NOT-HEX'])).toBe('23514');
    const visitor = await ownerVisitor(a, widget);
    const session = (column: string, value: unknown) => ownerCode(
      `INSERT INTO web_chat_sessions(account_id,web_widget_id,web_visitor_id,${column}) VALUES($1,$2,$3,$4)`, [a.accountId, widget, visitor, value]);
    expect(await session('page_url', 'https://example.com/?utm_source=x')).toBe('23514');
    expect(await session('page_url', 'https://example.com/#top')).toBe('23514');
    expect(await session('country', 'IND')).toBe('23514');
    expect(await session('device', 'tv')).toBe('23514');
    expect(await session('page_url', 'https://example.com/pricing')).toBe('ok');
  });

  it('accepts webchat conversations only with a widget of the same workspace, one per (contact, widget)', async () => {
    const widget = await ownerWidget(a, `Conversations ${randomUUID().slice(0, 6)}`);
    const widgetB = await ownerWidget(b, `Conversations ${randomUUID().slice(0, 6)}`);
    const contact = (await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Web visitor') RETURNING id",
      [a.accountId, a.users.owner.userId, `91001${Math.floor(Math.random() * 1e7).toString().padStart(7, '0')}`]))[0].id;
    const conv = (columns: string, values: unknown[]) => ownerCode(
      `INSERT INTO conversations(account_id,user_id,contact_id${columns}) VALUES($1,$2,$3${values.map((_, i) => `,$${i + 4}`).join('')})`,
      [a.accountId, a.users.owner.userId, contact, ...values]);
    const [webchat] = await q<{ channel: string; whatsapp_config_id: string | null }>(
      `INSERT INTO conversations(account_id,user_id,contact_id,channel,web_widget_id) VALUES($1,$2,$3,'webchat',$4)
       RETURNING channel, whatsapp_config_id`, [a.accountId, a.users.owner.userId, contact, widget]);
    expect(webchat).toEqual({ channel: 'webchat', whatsapp_config_id: null });
    expect(await conv(",channel", ['webchat'])).toBe('23514');
    expect(await conv(",channel,web_widget_id,whatsapp_config_id", ['webchat', widget, a.whatsappConfigId])).toBe('23514');
    expect(await conv(",channel,web_widget_id,instagram_account_id", ['webchat', widget, randomUUID()])).toBe('23514');
    expect(await conv(",channel,web_widget_id", ['whatsapp', widget])).toBe('23514');
    expect(await conv(",channel,instagram_account_id,web_widget_id", ['instagram', randomUUID(), widget])).toBe('23514');
    expect(await conv(",channel,web_widget_id", ['sms', widget])).toBe('23514');
    expect(await conv(",channel,web_widget_id", ['webchat', widgetB])).toBe('23503');
    expect(await conv(",channel,web_widget_id", ['webchat', widget])).toBe('23505');
    // The same contact still gets its WhatsApp conversation.
    expect(await conv('', [])).toBe('ok');
    expect((await q<{ channel: string }>('SELECT channel FROM conversations WHERE contact_id=$1 ORDER BY channel', [contact])).map((r) => r.channel))
      .toEqual(['webchat', 'whatsapp']);

    const constraints = await q<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint WHERE conrelid='conversations'::regclass
         AND conname IN ('conversations_channel_sender_check','conversations_web_widget_id_fkey') ORDER BY conname`);
    expect(constraints).toEqual([
      { conname: 'conversations_channel_sender_check', convalidated: true },
      { conname: 'conversations_web_widget_id_fkey', convalidated: true },
    ]);
    const [index] = await q<{ indisvalid: boolean; indisunique: boolean }>(
      "SELECT indisvalid, indisunique FROM pg_index WHERE indexrelid='idx_conversations_web_contact_widget'::regclass");
    expect(index).toEqual({ indisvalid: true, indisunique: true });
  });

  it('exports A\'s web chat rows only, without token_hash', async () => {
    const { sink, chunks } = memorySink();
    const counts = await buildWorkspaceExport(a.accountId, randomUUID(), sink, { pageSize: 2 });
    expect(counts.web_widgets).toBe((await q<{ n: number }>('SELECT count(*)::int AS n FROM web_widgets WHERE account_id=$1', [a.accountId]))[0].n);
    expect(counts.web_visitors).toBeGreaterThan(0);
    expect(counts.web_chat_sessions).toBeGreaterThan(0);
    const files = await unzip(Buffer.concat(chunks));
    const rows = (file: string) => (files.get(file) ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const file of ['web_widgets.jsonl', 'web_visitors.jsonl', 'web_chat_sessions.jsonl']) {
      expect(rows(file).length, file).toBeGreaterThan(0);
      expect(rows(file).every((row) => row.account_id === a.accountId), file).toBe(true);
    }
    expect(rows('web_visitors.jsonl').some((row) => 'token_hash' in row)).toBe(false);
    expect(rows('web_widgets.jsonl')[0].public_key).toMatch(/^wk_/);
  });

  it('deleting a workspace removes its widgets, visitors, sessions and webchat conversations, and nothing of another', async () => {
    const widget = await ownerWidget(noise, 'Noise site');
    const visitor = await ownerVisitor(noise, widget);
    const [conversation] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel,web_widget_id)
      VALUES($1,$2,$3,'webchat',$4) RETURNING id`, [noise.accountId, noise.users.owner.userId, noise.contactId, widget]);
    await q('INSERT INTO web_chat_sessions(account_id,web_widget_id,web_visitor_id,conversation_id,contact_id) VALUES($1,$2,$3,$4,$5)',
      [noise.accountId, widget, visitor, conversation.id, noise.contactId]);
    const countB = async () => (await q<{ n: number }>(`SELECT (SELECT count(*) FROM web_widgets WHERE account_id=$1)
      + (SELECT count(*) FROM web_visitors WHERE account_id=$1) + (SELECT count(*) FROM web_chat_sessions WHERE account_id=$1) AS n`, [b.accountId]))[0].n;
    const before = await countB();
    await q('DELETE FROM accounts WHERE id=$1', [noise.accountId]);
    const left = await q<{ n: number }>(`SELECT (SELECT count(*) FROM web_widgets WHERE account_id=$1)
      + (SELECT count(*) FROM web_visitors WHERE account_id=$1) + (SELECT count(*) FROM web_chat_sessions WHERE account_id=$1)
      + (SELECT count(*) FROM conversations WHERE account_id=$1) AS n`, [noise.accountId]);
    expect(Number(left[0].n)).toBe(0);
    expect(await countB()).toBe(before);
  });

  describe('appearance (v1.2-w6)', () => {
    const look = (over: Partial<WidgetAppearance> = {}): WidgetAppearance => ({ ...DEFAULT_APPEARANCE, ...over });
    const save = (t: TenantFixture, id: string, appearance: WidgetAppearance, role: 'admin' | 'agent' = 'admin') =>
      withTenant(ctx(t, role), (tx) => updateWidget(tx, who(t), id, { appearance }));
    const image = async (t: TenantFixture, over: { type?: string; size?: number; deleted?: boolean; library?: boolean } = {}) => (await q<{ id: string }>(
      `INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,in_library,deleted_at)
        VALUES($1,'chat-media',$2,$3,$4,$6,CASE WHEN $5 THEN now() END) RETURNING id::text`,
      [t.accountId, `account-${t.accountId}/library/${randomUUID()}`, over.type ?? 'image/png', over.size ?? 1000, over.deleted ?? false, over.library ?? true]))[0].id;
    const stored = async (id: string) => (await q<{ appearance: Record<string, unknown> }>('SELECT appearance FROM web_widgets WHERE id=$1', [id]))[0].appearance;

    it('saves the look once, with the field name only in the audit row', async () => {
      const id = await ownerWidget(a, `Look ${randomUUID().slice(0, 6)}`);
      const next = look({ color: '#0071e3', avatar: await image(a), launcher_image: await image(a, { type: 'image/webp', size: 1048576 }),
        texts: { ko: { title: '안녕 {x}', away: 'a\nb "quoted"' } } });
      expect((await save(a, id, next)).appearance).toEqual(next);
      expect(parseAppearance(await stored(id))).toEqual(next);
      await save(a, id, next);
      const audit = await q<{ metadata: unknown }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2", [a.accountId, id]);
      expect(audit.map((row) => row.metadata)).toEqual([{ fields: ['appearance'], enabled: true }]);
    });

    it('refuses another workspace\'s picture, a deleted one, a PDF and one over 1 MB, in either place', async () => {
      const id = await ownerWidget(a, `Pictures ${randomUUID().slice(0, 6)}`);
      const good = await image(a);
      for (const bad of [await image(b), await image(a, { deleted: true }), await image(a, { type: 'application/pdf' }), await image(a, { type: 'image/svg+xml' }),
        await image(a, { size: 1048577 }), randomUUID()]) {
        expect(await code(save(a, id, look({ avatar: bad, launcher_image: good })))).toBe('invalid_image');
        expect(await code(save(a, id, look({ launcher_image: bad })))).toBe('invalid_image');
      }
      expect(await stored(id)).toEqual({});
    });

    it('refuses a chat photo that is not in the library, but keeps a hidden picture the widget already uses', async () => {
      const id = await ownerWidget(a, `Library ${randomUUID().slice(0, 6)}`);
      const chatPhoto = await image(a, { library: false });
      expect(await code(save(a, id, look({ avatar: chatPhoto })))).toBe('invalid_image');
      const used = await image(a);
      await save(a, id, look({ avatar: used }));
      await q('UPDATE media_objects SET in_library=false WHERE id=$1', [used]);
      expect((await save(a, id, look({ avatar: used, color: '#0071e3' }))).appearance).toMatchObject({ avatar: used, color: '#0071e3' });
      expect(await code(save(a, id, look({ avatar: used, launcher_image: chatPhoto })))).toBe('invalid_image');
    });

    it('a library delete waits for a look being saved, then only hides the picture', async () => {
      const id = await ownerWidget(a, `Race ${randomUUID().slice(0, 6)}`);
      const used = await image(a);
      let deleting: Promise<{ outcome: string }> | undefined;
      let settled = false;
      await withTenant(ctx(a, 'admin'), async (tx) => {
        await updateWidget(tx, who(a), id, { appearance: look({ avatar: used }) });
        deleting = withTenant(ctx(a, 'admin'), (other) => prepareLibraryDelete(other, a.accountId, used, { userId: a.users.admin.userId, role: 'admin' }))
          .finally(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(settled).toBe(false);
      });
      expect((await deleting)?.outcome).toBe('hidden');
    });

    it('is closed to a non-admin and to another workspace', async () => {
      const id = await ownerWidget(a, `Closed ${randomUUID().slice(0, 6)}`);
      expect(await code(save(a, id, look({ color: '#000000' }), 'agent'))).not.toBe('ok');
      expect(await code(save(b, id, look({ color: '#000000' })))).toBe('not_found');
      expect(await code(withTenant(ctx(b), (tx) => getWidget(tx, b.accountId, id)))).toBe('not_found');
      expect(await stored(id)).toEqual({});
    });

    it('lets the branding be hidden only with web_chat_unbranded, and keeps a widget editable after the plan loses it', async () => {
      const id = await ownerWidget(a, `Brand ${randomUUID().slice(0, 6)}`);
      expect(await code(save(a, id, look({ hide_branding: true })))).toBe('plan_limit');
      expect(await stored(id)).toEqual({});
      try {
        await override(a, { web_chat: true, web_chat_unbranded: true });
        expect((await save(a, id, look({ hide_branding: true }))).appearance).toMatchObject({ hide_branding: true });
      } finally {
        await override(a, { web_chat: true });
      }
      expect((await save(a, id, look({ hide_branding: true, color: '#123456' }))).appearance).toMatchObject({ hide_branding: true, color: '#123456' });
      await save(a, id, look({ color: '#123456' }));
      expect(await code(save(a, id, look({ hide_branding: true, color: '#123456' })))).toBe('plan_limit');
    });
  });

  describe('display rules and duplicate (v1.2-w7)', () => {
    const RULES: DisplayRules = { ...DEFAULT_DISPLAY_RULES, pages: { mode: 'only', patterns: ['/pricing', '/blog/*'] }, launcher: 'hide',
      teaser: { enabled: true, text: 'Private teaser', after_seconds: 3 } };
    const audits = (id: string) => q<{ action: string; metadata: Record<string, unknown> }>(
      'SELECT action, metadata FROM audit_logs WHERE resource_id=$1 ORDER BY created_at, id', [id]);
    const row = async (id: string) => (await q('SELECT * FROM web_widgets WHERE id=$1', [id]))[0];
    const count = async (t: TenantFixture) => (await q<{ n: number }>('SELECT count(*)::int AS n FROM web_widgets WHERE account_id=$1', [t.accountId]))[0].n;
    const rename = `Rules ${randomUUID().slice(0, 8)}`;

    it('saves the rules once, with the field name only in the audit row', async () => {
      await override(a, { web_chat: true }, { web_widgets: null });
      const id = await ownerWidget(a, rename);
      const saved = await withTenant(ctx(a), (tx) => updateWidget(tx, who(a), id, { display_rules: RULES }));
      expect(saved.display_rules).toEqual(RULES);
      const before = await row(id);
      await withTenant(ctx(a), (tx) => updateWidget(tx, who(a), id, { display_rules: RULES }));
      expect(await row(id)).toEqual(before);
      const log = await audits(id);
      expect(log).toEqual([{ action: 'webchat.widget_updated', metadata: { fields: ['display_rules'], enabled: true } }]);
      expect(JSON.stringify(log)).not.toContain('Private teaser');
    });

    it('is closed to another workspace and to a non-admin', async () => {
      const id = await ownerWidget(b, `Rules ${randomUUID().slice(0, 8)}`);
      const before = await row(id);
      expect(await code(withTenant(ctx(a), (tx) => updateWidget(tx, who(a), id, { display_rules: RULES })))).toBe('not_found');
      expect(await code(withTenant(ctx(b, 'agent'), (tx) => updateWidget(tx, who(b), id, { display_rules: RULES })))).not.toBe('ok');
      const [inA, inB] = [await count(a), await count(b)];
      expect(await code(withTenant(ctx(a), (tx) => duplicateWidget(tx, who(a), id)))).toBe('not_found');
      expect(await code(withTenant(ctx(b, 'agent'), (tx) => duplicateWidget(tx, who(b), id)))).not.toBe('ok');
      expect([await count(a), await count(b)]).toEqual([inA, inB]);
      expect(await row(id)).toEqual(before);
    });

    it('copies everything under a new key, switched off, with the next free name', async () => {
      const name = `Copy ${randomUUID().slice(0, 8)}`;
      const id = await ownerWidget(a, name);
      await q(`UPDATE web_widgets SET allowed_domains='{shop.example.com}', settings='{"visitor_uploads":true}', appearance='{"color":"#0071e3"}',
        prechat_form='{"mode":"before"}', display_rules=$2::jsonb WHERE id=$1`, [id, JSON.stringify(RULES)]);
      const source = await row(id);
      const copy = await withTenant(ctx(a), (tx) => duplicateWidget(tx, who(a), id));
      expect(copy).toMatchObject({ name: `${name} (2)`, enabled: false });
      const stored = await row(copy.id);
      for (const column of ['account_id', 'allowed_domains', 'settings', 'appearance', 'display_rules', 'prechat_form']) expect(stored[column], column).toEqual(source[column]);
      expect(stored.public_key).not.toBe(source.public_key);
      expect(stored.created_by_user_id).toBe(a.users.admin.userId);
      expect(await audits(copy.id)).toEqual([{ action: 'webchat.widget_duplicated', metadata: { source_id: id, fields: [] } }]);
      expect((await withTenant(ctx(a), (tx) => duplicateWidget(tx, who(a), id))).name).toBe(`${name} (3)`);
      const long = await ownerWidget(a, `${'x'.repeat(74)}😀xxxx`);
      const cut = await withTenant(ctx(a), (tx) => duplicateWidget(tx, who(a), long));
      expect(cut.name).toBe(`${'x'.repeat(74)} (2)`);
      await withTenant(ctx(a), (tx) => deleteWidget(tx, who(a), id));
      expect(await code(withTenant(ctx(a), (tx) => duplicateWidget(tx, who(a), id)))).toBe('not_found');
    });

    it('needs room under web_widgets and the web_chat feature', async () => {
      const id = await ownerWidget(a, `Full ${randomUUID().slice(0, 8)}`);
      const before = await count(a);
      await override(a, { web_chat: true }, { web_widgets: 1 });
      expect(await code(withTenant(ctx(a), (tx) => duplicateWidget(tx, who(a), id)))).toBe('plan_limit');
      await override(a, { web_chat: false }, { web_widgets: null });
      expect(await code(withTenant(ctx(a), (tx) => duplicateWidget(tx, who(a), id)))).toBe('plan_limit');
      expect(await count(a)).toBe(before);
      await override(a, { web_chat: true }, { web_widgets: null });
    });
  });

  it('[v1.2-w6] the plan key list keeps every earlier key and adds web_chat_unbranded', async () => {
    const [{ keys }] = await q<{ keys: string[] }>('SELECT crm_plan_feature_keys() AS keys');
    expect(keys).toEqual([...FEATURES]);
    // The keys of 20270204200000, spelled out: a later list must stay a superset.
    expect(keys).toEqual(expect.arrayContaining(['campaign_scheduling', 'contact_export', 'api_campaigns', 'click_tracking', 'retargeting',
      'workspace_attributes', 'appointments', 'storefront', 'online_meetings', 'courier_shipping', 'instagram', 'broadcasts', 'ai_assistant',
      'meta_ads', 'api_access', 'advanced_reports', 'member_channel_access', 'audit_log', 'web_chat']));
    expect(keys).toContain('web_chat_unbranded');
  });

  it('lets a plan version carry web_chat and web_widgets, and nothing outside the key lists', async () => {
    await q("INSERT INTO plans(id,name,features,limits) VALUES($1,'Web chat test','{}','{}')", [plan]);
    const publish = async (features: Record<string, unknown>, limits: Record<string, unknown>) => {
      const [{ current_version }] = await q<{ current_version: number }>('SELECT current_version FROM plans WHERE id=$1', [plan]);
      const [{ h }] = await q<{ h: string }>('SELECT crm_platform_plan_hash($1,$2,$3::jsonb,$4::jsonb) AS h',
        [plan, current_version, JSON.stringify(features), JSON.stringify(limits)]);
      return pool().query('SELECT crm_platform_publish_plan_version($1,$2::jsonb,$3::jsonb,$4,$5,$6) AS v',
        [plan, JSON.stringify(features), JSON.stringify(limits), 'web chat test', 'ops@bodhinox.test', h]);
    };
    const published = await publish({ web_chat: true, web_chat_unbranded: true }, { web_widgets: 2 });
    expect(published.rows[0].v).toBeGreaterThan(0);
    const [row] = await q<{ features: Record<string, unknown>; limits: Record<string, unknown> }>('SELECT features, limits FROM plans WHERE id=$1', [plan]);
    expect(row).toEqual({ features: { web_chat: true, web_chat_unbranded: true }, limits: { web_widgets: 2 } });
    await expect(publish({ web_chat_unknown: true }, {})).rejects.toThrow();
    await expect(publish({}, { web_widgets_unknown: 1 })).rejects.toThrow();
  });
});
