// Real-database proof for A02: files in saved replies, private saved replies and template stars. The routes run with the
// constrained app role; the direct queries prove that the database, not the routes, keeps a private reply to its owner.
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Role = 'owner' | 'admin' | 'agent' | 'viewer';
const h = vi.hoisted(() => ({ ctx: { accountId: '', userId: '', role: 'agent' as string } }));
vi.mock('@/lib/auth/account', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/account')>();
  const current = async () => {
    const { createScopedClient } = await import('@/lib/data/server');
    return { ...h.ctx, db: createScopedClient(h.ctx as never), account: { id: h.ctx.accountId, name: 'A02' } };
  };
  return { ...real, getCurrentAccount: current, requireRole: async (minimum: Role) => {
    const { hasMinRole } = await import('@/lib/auth/roles');
    if (!hasMinRole(h.ctx.role as Role, minimum)) throw new real.ForbiddenError('Insufficient workspace role');
    return current();
  } };
});

import { GET as getStars, PUT as putStars } from '@/app/api/whatsapp/templates/state/route';
import { listAgentAssets, replaceAgentAssets } from '@/lib/ai/agent-assets';
import { disconnectDatabases, getAuthPrisma, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { executeQuery } from '@/lib/repositories/crm';
import { findMediaReferences, prepareLibraryDelete } from '@/lib/inbox/media-library';
import { setQuickReplyFavourite } from '@/lib/inbox/saved-filters-store';
import { buildWorkspaceExport } from '@/lib/jobs/workspace-export';
import { DELETE, PATCH } from './[id]/route';
import { GET, POST } from './route';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const users = { owner: randomUUID(), admin: randomUUID(), mia: randomUUID(), noor: randomUUID(), viewer: randomUUID(), other: randomUUID() };
const as = (userId: string, role: Role, accountId = A): TenantContext & { userId: string } => ({ accountId, userId, role });
const mia = as(users.mia, 'agent'), noor = as(users.noor, 'agent'), admin = as(users.admin, 'admin'), boss = as(users.owner, 'owner');
const viewer = as(users.viewer, 'viewer'), other = as(users.other, 'owner', B);
let db: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

type Json = Record<string, unknown>;
const call = async (who: TenantContext, run: () => Promise<Response>) => {
  h.ctx = who as typeof h.ctx;
  const res = await run();
  return { status: res.status, body: await res.json() as Json };
};
const req = (method: string, body?: unknown) => new Request('http://localhost/x', { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const create = (who: TenantContext, body: unknown) => call(who, () => POST(req('POST', body)));
const edit = (who: TenantContext, id: string, body: unknown) => call(who, () => PATCH(req('PATCH', body), { params: Promise.resolve({ id }) }));
const remove = (who: TenantContext, id: string) => call(who, () => DELETE(req('DELETE'), { params: Promise.resolve({ id }) }));
const list = async (who: TenantContext) => (await call(who, () => GET())).body.quick_replies as Json[];
const made = async (who: TenantContext, body: Json) => {
  const res = await create(who, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.quick_reply as Json & { id: string };
};
const media = async (name: string, type: string, account = A, inLibrary = true) => String((await q(
  `INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size,original_name,in_library)
   VALUES($1,$2,'chat-media',$3,$4,1234,$5,$6) RETURNING id`,
  [account, account === A ? users.admin : users.other, `account-${account}/library/${randomUUID()}-${name}`, type, name, inLibrary]))[0].id);
const template = async (name: string, account = A) => String((await q(
  "INSERT INTO message_templates(account_id,user_id,name,body_text,status) VALUES($1,$2,$3,'Hi','APPROVED') RETURNING id",
  [account, account === A ? users.owner : users.other, `${name}_${Date.now()}`]))[0].id);

/** The quick_replies.jsonl of the workspace's real export file. */
async function exportedReplies(): Promise<string> {
  const parts: Buffer[] = [];
  await buildWorkspaceExport(A, randomUUID(), { write: async (chunk: Uint8Array) => { parts.push(Buffer.from(chunk)); }, finish: async () => 0, abort: async () => undefined } as never);
  const zip = Buffer.concat(parts);
  // The central directory gives each entry's offset and size.
  for (let at = zip.readUInt32LE(zip.length - 6); zip.readUInt32LE(at) === 0x02014b50;) {
    const size = zip.readUInt32LE(at + 20), nameLength = zip.readUInt16LE(at + 28), start = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    if (name === 'quick_replies.jsonl') return inflateRawSync(zip.subarray(start + 30 + nameLength, start + 30 + nameLength + size)).toString('utf8');
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  throw new Error('quick_replies.jsonl is not in the export');
}

describe.skipIf(!ownerUrl || !appUrl || !authUrl || !workerUrl)('A02 saved replies and template stars on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const roles = [await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`, await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`,
      await getAuthPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`];
    if (roles.map(([row]) => row.role).join() !== 'bodhinox_app,bodhinox_worker,bodhinox_auth') throw new Error('Requires constrained test credentials');
    for (const user of Object.values(users))
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'A02','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'A02 A',$2),($3,'A02 B',$4)", [A, users.owner, B, users.other]);
    for (const { accountId, userId, role } of [boss, admin, mia, noor, viewer, other])
      await q('INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,$3)', [accountId, userId, role]);
  });
  beforeEach(() => { vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [Object.values(users)]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe('private replies', () => {
    it('only the owner sees, changes, stars and deletes one; admins, the workspace owner and another workspace get not found', async () => {
      const mine = await made(mia, { title: 'Mine', content_text: 'secret-one', private: true });
      expect(mine).toMatchObject({ owner_user_id: users.mia, user_id: users.mia, files: [] });
      const ids = async (who: TenantContext) => (await list(who)).map((row) => row.id);
      expect(await ids(mia)).toContain(mine.id);
      for (const who of [noor, admin, boss, viewer, other]) expect(await ids(who)).not.toContain(mine.id);
      for (const who of [noor, admin, boss, other]) {
        expect((await edit(who, mine.id, { title: 'Taken' })).status).toBe(404);
        expect((await edit(who, mine.id, { private: false })).status).toBe(404);
        expect((await remove(who, mine.id)).status).toBe(404);
        await expect(setQuickReplyFavourite(who, mine.id, true)).rejects.toMatchObject({ status: 404 });
        // The generic data API, as a browser uses it.
        const read = await executeQuery({ resource: 'quick_replies', operation: 'select', projection: '*', filters: [{ field: 'id', op: 'eq', value: mine.id }] }, who, true);
        expect(read).toMatchObject({ data: [], error: null });
      }
      expect((await edit(mia, mine.id, { title: 'Renamed' })).status).toBe(200);
      await setQuickReplyFavourite(mia, mine.id, true);
      // Still private with the switch off.
      vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', '');
      expect(await ids(mia)).toContain(mine.id);
      expect(await ids(admin)).not.toContain(mine.id);
      expect((await edit(admin, mine.id, { title: 'Taken' })).status).toBe(404);
      expect((await q('SELECT title, owner_user_id::text AS owner FROM quick_replies WHERE id=$1', [mine.id]))).toEqual([{ title: 'Renamed', owner: users.mia }]);
      expect((await remove(mia, mine.id)).status).toBe(200);
    });

    it('is enforced by the database for the app and worker roles', async () => {
      const mine = await made(mia, { title: 'Mine', content_text: 'secret-two', private: true });
      for (const [who, client] of [[admin, getPrisma()], [boss, getPrisma()], [admin, getWorkerPrisma()], [{ accountId: A, role: 'owner' }, getWorkerPrisma()]] as const) {
        const run = <T>(op: Parameters<typeof withTenant<T>>[1]) => withTenant(who, op, client);
        expect(await run((tx) => tx.$queryRaw`SELECT 1 FROM quick_replies WHERE id=${mine.id}::uuid`)).toEqual([]);
        expect(await run((tx) => tx.$executeRaw`UPDATE quick_replies SET owner_user_id=NULL WHERE id=${mine.id}::uuid`)).toBe(0);
        expect(await run((tx) => tx.$executeRaw`DELETE FROM quick_replies WHERE id=${mine.id}::uuid`)).toBe(0);
        // Nobody writes a private reply in someone else's name.
        await expect(run((tx) => tx.$executeRaw`INSERT INTO quick_replies(user_id,title,content_text,owner_user_id) VALUES(${users.mia}::uuid,'x','x',${users.mia}::uuid)`)).rejects.toThrow(/row-level security/);
      }
      // Nor does the owner hand one to someone else.
      for (const target of [users.noor, users.admin])
        await expect(withTenant(mia, (tx) => tx.$executeRaw`UPDATE quick_replies SET owner_user_id=${target}::uuid WHERE id=${mine.id}::uuid`, getPrisma())).rejects.toThrow(/row-level security/);
      expect((await q('SELECT owner_user_id FROM quick_replies WHERE id=$1', [mine.id]))[0].owner_user_id).toBe(users.mia);
      await remove(mia, mine.id);
    });

    it('the owner can share one; a shared reply never becomes private', async () => {
      const reply = await made(mia, { title: 'Later shared', content_text: 'Hello', private: true });
      expect((await edit(mia, reply.id, { private: true })).status).toBe(200);
      expect((await edit(mia, reply.id, { private: false })).status).toBe(200);
      expect((await list(noor)).find((row) => row.id === reply.id)).toMatchObject({ owner_user_id: null, content_text: 'Hello' });
      for (const who of [mia, noor, admin])
        expect(await edit(who, reply.id, { private: true })).toMatchObject({ status: 409, body: { code: 'already_shared' } });
      // Nor through the generic data API.
      for (const values of [{ owner_user_id: users.mia }, { files: [] }]) {
        const res = await executeQuery({ resource: 'quick_replies', operation: 'update', values, filters: [{ field: 'id', op: 'eq', value: reply.id }] }, mia, true);
        expect(res.error).toBeTruthy();
      }
      expect((await q('SELECT owner_user_id FROM quick_replies WHERE id=$1', [reply.id]))[0].owner_user_id).toBeNull();
      await remove(mia, reply.id);
    });

    it('is not in the workspace export, and an AI agent cannot be given one, not even by its owner', async () => {
      vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true');
      const payload = { kind: 'buttons', body: 'Choose', buttons: [{ id: 'a', title: 'A' }] };
      const secret = await made(admin, { title: 'secret-card', kind: 'interactive', interactive_payload: payload, private: true });
      const shared = await made(admin, { title: 'shared-card', kind: 'interactive', interactive_payload: payload });
      const text = await exportedReplies();
      expect(text).toContain(shared.id);
      expect(text).not.toContain(secret.id);

      const agent = String((await q("INSERT INTO ai_agents(account_id,name) VALUES($1,'A02 agent') RETURNING id", [A]))[0].id);
      const offered = (await listAgentAssets(admin, agent)).available?.map((asset) => asset.ref_id);
      expect(offered).toContain(shared.id);
      expect(offered).not.toContain(secret.id);
      const allow = (ref_id: string) => replaceAgentAssets(admin, agent, { assets: [{ kind: 'saved_message', ref_id, when_to_use: '' }] });
      await expect(allow(secret.id)).rejects.toMatchObject({ code: 'not_found' });
      expect(await q('SELECT 1 FROM ai_agent_assets WHERE account_id=$1', [A])).toEqual([]);
      await q('DELETE FROM ai_agents WHERE id=$1', [agent]);
      for (const { id } of [secret, shared]) await remove(admin, id);
    });

    it('goes when the member leaves; their shared replies and everyone else’s stay', async () => {
      const leaver = randomUUID();
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'A02','test-only-hash')", [leaver, `${leaver}@example.invalid`]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, leaver]);
      const who = as(leaver, 'agent');
      const gone = await made(who, { title: 'Mine', content_text: 'x', private: true });
      const stays = await made(who, { title: 'Ours', content_text: 'x' });
      const mias = await made(mia, { title: 'Mia', content_text: 'x', private: true });
      const starred = await template('leaver');
      expect((await call(who, () => putStars(req('PUT', { template_id: starred, starred: true })))).status).toBe(200);
      // As the role the app removes members with (src/lib/repositories/memberships.ts); it cannot read saved replies itself.
      expect(await getAuthPrisma().$executeRaw`DELETE FROM account_memberships WHERE account_id=${A}::uuid AND user_id=${leaver}::uuid`).toBe(1);
      expect((await q('SELECT id FROM quick_replies WHERE id = ANY($1::uuid[])', [[gone.id, stays.id, mias.id]])).map((row) => row.id).sort()).toEqual([stays.id, mias.id].sort());
      expect(await q('SELECT 1 FROM template_member_state WHERE user_id=$1', [leaver])).toEqual([]);
      await q('DELETE FROM quick_replies WHERE id = ANY($1::uuid[])', [[stays.id, mias.id]]);
      await q('DELETE FROM auth_users WHERE id=$1', [leaver]);
    });
  });

  describe('files', () => {
    it('stores address, type and name from the library, in the order asked, with or without text', async () => {
      const [photo, voice] = [await media('photo.png', 'image/png'), await media('voice.ogg', 'audio/ogg')];
      const reply = await made(mia, { title: 'Files only', file_ids: [voice.toUpperCase(), photo] });
      expect(reply.content_text).toBeNull();
      expect(reply.files).toEqual([
        { id: voice, url: expect.stringContaining('chat-media'), kind: 'audio', filename: 'voice.ogg', content_type: 'audio/ogg', byte_size: 1234 },
        { id: photo, url: expect.stringContaining('photo.png'), kind: 'image', filename: 'photo.png', content_type: 'image/png', byte_size: 1234 },
      ]);
      expect((await list(noor)).find((row) => row.id === reply.id)?.files).toEqual(reply.files);
      // An editor that knows nothing of files changes the title and keeps them.
      vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', '');
      expect((await edit(noor, reply.id, { title: 'New name', kind: 'text', content_text: '' })).status).toBe(200);
      vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', 'true');
      expect((await list(mia)).find((row) => row.id === reply.id)).toMatchObject({ title: 'New name', files: reply.files });
      expect(await edit(mia, reply.id, { file_ids: [] })).toMatchObject({ status: 400, body: { code: 'content_required' } });
      expect((await edit(mia, reply.id, { content_text: 'Now text', file_ids: [] })).status).toBe(200);
      expect((await list(mia)).find((row) => row.id === reply.id)).toMatchObject({ content_text: 'Now text', files: [] });
      await remove(mia, reply.id);
    });

    it('refuses files of another workspace, outside the library or deleted, more than 5, twice, and with buttons', async () => {
      const own = await media('own.pdf', 'application/pdf');
      const theirs = await media('theirs.pdf', 'application/pdf', B);
      const inbound = await media('inbound.pdf', 'application/pdf', A, false);
      const deleted = await media('deleted.pdf', 'application/pdf');
      await q('UPDATE media_objects SET deleted_at=now() WHERE id=$1', [deleted]);
      const reply = await made(mia, { title: 'T', content_text: 'x' });
      for (const id of [theirs, inbound, deleted, randomUUID()]) {
        expect(await create(mia, { title: 'T', content_text: 'x', file_ids: [own, id] })).toMatchObject({ status: 404, body: { code: 'file_not_found' } });
        expect(await edit(mia, reply.id, { file_ids: [id] })).toMatchObject({ status: 404, body: { code: 'file_not_found' } });
      }
      for (const file_ids of [Array.from({ length: 6 }, () => randomUUID()), [own, own], ['x'], own, null])
        expect(await create(mia, { title: 'T', content_text: 'x', file_ids })).toMatchObject({ status: 400, body: { code: 'files_invalid' } });
      const card = { kind: 'interactive', interactive_payload: { kind: 'buttons', body: 'Choose', buttons: [{ id: 'a', title: 'A' }] } };
      expect(await create(mia, { title: 'T', ...card, file_ids: [own] })).toMatchObject({ status: 400, body: { code: 'files_text_only' } });
      expect((await create(mia, { title: 'T', content_text: ' ' })).status).toBe(400);
      expect((await create(viewer, { title: 'T', content_text: 'x', file_ids: [own] })).status).toBe(403);
      // Turning a reply with files into buttons clears them.
      expect((await edit(mia, reply.id, { file_ids: [own] })).status).toBe(200);
      expect((await edit(mia, reply.id, card)).status).toBe(200);
      expect((await list(mia)).find((row) => row.id === reply.id)).toMatchObject({ kind: 'interactive', files: [] });
      await remove(mia, reply.id);
      expect(await q('SELECT 1 FROM quick_replies WHERE account_id=$1', [A])).toEqual([]);
      await expect(q("INSERT INTO quick_replies(account_id,user_id,title,files) VALUES($1,$2,'x','[1,2,3,4,5,6]')", [A, users.mia])).rejects.toThrow(/quick_replies_files_check/);
    });

    it('a delete from the library sees a shared reply and the own private one, never another member’s', async () => {
      const [shared, secret] = [await media('shared.png', 'image/png'), await media('secret.png', 'image/png')];
      const reply = await made(mia, { title: 'Shared', content_text: 'x', file_ids: [shared] });
      const mine = await made(mia, { title: 'Mine', content_text: 'x', private: true, file_ids: [secret] });
      const key = async (id: string) => String((await q('SELECT object_key FROM media_objects WHERE id=$1', [id]))[0].object_key);
      const refs = async (who: TenantContext, id: string) => { const k = await key(id); return withTenant(who, (tx) => findMediaReferences(tx, A, 'chat-media', k)); };
      expect(await refs(admin, shared)).toEqual(['quick_reply']);
      expect(await refs(mia, secret)).toEqual(['quick_reply']);
      expect(await refs(admin, secret)).toEqual([]);

      expect(await withTenant(admin, (tx) => prepareLibraryDelete(tx, A, shared, admin))).toMatchObject({ outcome: 'hidden', references: ['quick_reply'] });
      expect(await withTenant(admin, (tx) => prepareLibraryDelete(tx, A, secret, admin))).toMatchObject({ outcome: 'remove' });
      const rows = await list(mia);
      expect((rows.find((row) => row.id === reply.id)?.files as Json[])[0]).not.toHaveProperty('available');
      expect((rows.find((row) => row.id === mine.id)?.files as Json[])[0]).toMatchObject({ id: secret, filename: 'secret.png', available: false });
      // Both replies can still be edited while they keep the file.
      expect((await edit(mia, reply.id, { file_ids: [shared], content_text: 'y' })).status).toBe(200);
      expect((await edit(mia, mine.id, { file_ids: [secret], content_text: 'y' })).status).toBe(200);
      for (const { id } of [reply, mine]) await remove(mia, id);
    });
  });

  it('with the switch off the old fields work as before and the new ones are refused, never dropped', async () => {
    vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', '');
    const reply = await made(mia, { title: 'Plain', content_text: 'Hello' });
    expect(reply).toMatchObject({ title: 'Plain', kind: 'text', content_text: 'Hello', interactive_payload: null, account_id: A, user_id: users.mia, owner_user_id: null, files: [] });
    for (const extra of [{ private: true }, { file_ids: [randomUUID()] }]) {
      expect((await create(mia, { title: 'New', content_text: 'x', ...extra })).status).toBe(404);
      expect((await edit(mia, reply.id, extra)).status).toBe(404);
    }
    expect((await edit(mia, reply.id, { title: ' ' })).status).toBe(400);
    expect((await edit(mia, reply.id, { kind: 'text', content_text: ' ' })).status).toBe(400);
    expect(await edit(mia, reply.id, { content_text: 'Changed' })).toEqual({ status: 200, body: { ok: true } });
    expect((await list(noor)).map((row) => row.content_text)).toEqual(['Changed']);
    expect((await edit(mia, 'nope', { title: 'x' })).status).toBe(404);
    await remove(mia, reply.id);
  });

  describe('template stars', () => {
    const save = (who: TenantContext, body: unknown) => call(who, () => putStars(req('PUT', body)));
    const read = async (who: TenantContext) => (await call(who, () => getStars())).body;

    it('keeps stars and recent use per member, newest first', async () => {
      const [one, two, three] = [await template('one'), await template('two'), await template('three')];
      for (const id of [one, two]) expect(await save(mia, { template_id: id, starred: true })).toEqual({ status: 200, body: { template_id: id, starred: true } });
      for (const id of [two, three, one]) expect((await save(mia, { template_id: id, used: true })).status).toBe(200);
      expect((await save(noor, { template_id: three, starred: true })).status).toBe(200);
      expect(await read(mia)).toEqual({ starred: [two, one], recent: [one, three, two] });
      expect(await read(noor)).toEqual({ starred: [three], recent: [] });
      expect(await read(admin)).toEqual({ starred: [], recent: [] });
      // Starring again keeps its place; unstarring keeps the recent use.
      await save(mia, { template_id: one, starred: true });
      await save(mia, { template_id: two, starred: false });
      expect(await read(mia)).toEqual({ starred: [one], recent: [one, three, two] });
      expect(await withTenant(admin, (tx) => tx.$executeRaw`UPDATE template_member_state SET starred_at=NULL`)).toBe(0);
      await expect(withTenant(admin, (tx) => tx.$executeRaw`INSERT INTO template_member_state(user_id,template_id) VALUES(${users.mia}::uuid,${one}::uuid)`)).rejects.toThrow(/row-level security/);
      await q('DELETE FROM message_templates WHERE id=$1', [one]);
      expect(await read(mia)).toEqual({ starred: [], recent: [three, two] });
    });

    it('refuses another workspace’s template, one hidden from the member, viewers, bad input and the switch off', async () => {
      const [own, theirs] = [await template('own'), await template('theirs', B)];
      expect((await save(mia, { template_id: theirs, starred: true })).status).toBe(404);
      expect((await save(mia, { template_id: randomUUID(), used: true })).status).toBe(404);
      for (const body of [null, {}, { template_id: own }, { template_id: own, used: false }, { template_id: 'x', starred: true }, { template_id: own, starred: true, used: true }])
        expect((await save(mia, body)).status, JSON.stringify(body)).toBe(400);
      expect((await save(viewer, { template_id: own, starred: true })).status).toBe(403);
      const team = String((await q("INSERT INTO teams(account_id,name) VALUES($1,'A02 team') RETURNING id", [A]))[0].id);
      await q('INSERT INTO template_team_limits(account_id,template_id,team_id) VALUES($1,$2,$3)', [A, own, team]);
      vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', 'true');
      expect((await save(mia, { template_id: own, starred: true })).status).toBe(404);
      expect((await save(admin, { template_id: own, starred: true })).status).toBe(200);
      vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', '');
      expect((await save(admin, { template_id: own, starred: true })).status).toBe(404);
      expect((await call(admin, () => getStars())).status).toBe(404);
    });
  });
});
