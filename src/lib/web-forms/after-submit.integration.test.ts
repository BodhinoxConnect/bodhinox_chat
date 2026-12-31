// Backlog 189 on PostgreSQL: what a visitor gets after sending a web form.
//   - Staff: admins only; a file must be in this workspace's library; a client that does not send the setting keeps it.
//   - Visitors: the address or file link comes with the finish only (never from the form, an open step or a filled honeypot).
//   - The download: the form's own live signed link, as an attachment; gone when the file leaves the library or the form, the form closes or the
//     workspace is suspended. The form then still finishes with its message, the library's delete names it, and a form alone never keeps the file.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  getMedia: async (_ctx: unknown, _bucket: string, key: string) => {
    stored.keys.push(key);
    return { contentType: 'application/pdf', object: { Body: { transformToWebStream: () => new Blob(['the file']).stream() } } };
  },
}));

import { POST as draftRoute } from '@/app/api/public/forms/[key]/draft/route';
import { GET as fileRoute } from '@/app/api/public/forms/[key]/file/route';
import { GET as formRoute } from '@/app/api/public/forms/[key]/route';
import { POST as stepRoute } from '@/app/api/public/forms/[key]/step/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { findMediaReferences, prepareLibraryDelete } from '@/lib/inbox/media-library';
import { FILE_LINK_TTL_S, WEB_FORM_LIMITS } from './config';
import { signFormFile } from './ref';
import { createWebForm, getWebForm, updateWebForm, WebFormError } from './service';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
const ORIGIN = new URL(process.env.APP_URL).origin;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const admin = { accountId: A, userId: ownerA, role: 'admin' as const };
const ADDRESS = 'https://example.com/welcome?from=form';
let db: pg.Client;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => e instanceof WebFormError ? `${e.status}:${e.code}` : String(e));

async function media(accountId: string, name: string, inLibrary = true) {
  const [{ id }] = await q<{ id: string }>(`INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size,original_name,in_library)
    VALUES($1,$2,'chat-media',$3,'application/pdf',8,$4,$5) RETURNING id::text AS id`,
  [accountId, accountId === A ? ownerA : ownerB, `account-${accountId}/library/${randomBytes(6).toString('hex')}.pdf`, name, inLibrary]);
  return id;
}
async function liveForm(after?: object) {
  const form = await createWebForm(admin, { name: 'Signup' });
  const saved = await updateWebForm(admin, form.id, { status: 'live', ...(after && { after_submit: after }) });
  return { ...saved!, field: saved!.definition.screens[0].fields[0].id };
}
const at = (key: string) => ({ params: Promise.resolve({ key }) });
const post = async (route: typeof stepRoute, key: string, body: object) => (await route(new Request(`${ORIGIN}/api/public/forms/${key}/x`, {
  method: 'POST', body: JSON.stringify(body), headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.60' },
}), at(key))).json() as Promise<Record<string, unknown> & { after?: { type: string; name?: string; url: string } }>;
async function finish(form: { public_key: string; field: string }, extra: object = {}) {
  const { token } = await post(draftRoute, form.public_key, {});
  return post(stepRoute, form.public_key, { token, screen: 0, answers: { [form.field]: 'Asha' }, finish: true, ...extra });
}
const download = (key: string, address: string) => fileRoute(new Request(new URL(address, ORIGIN), { headers: { 'x-forwarded-for': '203.0.113.60' } }), at(key));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('after submitting a web form (backlog 189)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Forms', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    for (const [id, owner] of [[A, ownerA], [B, ownerB]]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Forms',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
    }
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('a form shows its message until an admin chooses more, and a client that does not send the setting keeps it', async () => {
    const form = await liveForm();
    expect(form.after_submit).toEqual({ type: 'message' });
    expect(await finish(form)).toEqual({ step: 1, finished: true });
    // A row of before this change, as the previous release writes it.
    await q("INSERT INTO web_forms(account_id,public_key,name,definition) VALUES($1,$2,'Old','{}')", [A, randomBytes(6).toString('hex')]);
    expect(await q("SELECT after_submit, after_submit_url, after_submit_media_id FROM web_forms WHERE account_id=$1 AND name='Old'", [A]))
      .toEqual([{ after_submit: 'message', after_submit_url: null, after_submit_media_id: null }]);

    expect((await updateWebForm(admin, form.id, { after_submit: { type: 'url', url: ADDRESS } }))!.after_submit).toEqual({ type: 'url', url: ADDRESS });
    const old = await updateWebForm(admin, form.id, { name: 'Renamed', definition: form.definition, status: 'live', reminder_enabled: false, reminder_after_minutes: 60, reminder_text: null });
    expect(old).toMatchObject({ name: 'Renamed', after_submit: { type: 'url', url: ADDRESS } });
    expect(await code(updateWebForm(admin, form.id, { after_submit: { type: 'url', url: 'http://example.com' } }))).toBe('422:after_submit_url');
    // Members read it; only an admin changes it (row-level security, behind the route's own check).
    for (const role of ['agent', 'viewer'] as const) await updateWebForm({ ...admin, role }, form.id, { after_submit: { type: 'message' } }).catch(() => null);
    expect((await getWebForm({ ...admin, role: 'viewer' }, form.id))!.after_submit).toEqual({ type: 'url', url: ADDRESS });
  });

  it('takes only a file of its own library, in the service and in the database', async () => {
    const form = await liveForm();
    const own = await media(A, 'Guide.pdf'), foreign = await media(B, 'Foreign.pdf'), loose = await media(A, 'Loose.pdf', false);
    const choose = (media_id: string) => updateWebForm(admin, form.id, { after_submit: { type: 'file', media_id } });
    for (const id of [foreign, loose, randomUUID()]) expect(await code(choose(id))).toBe('422:after_submit_file');
    expect((await getWebForm(admin, form.id))!.after_submit).toEqual({ type: 'message' });
    expect((await choose(own))!.after_submit).toEqual({ type: 'file', media_id: own, filename: 'Guide.pdf' });
    expect(await updateWebForm({ accountId: B, userId: ownerB, role: 'admin' }, form.id, { after_submit: { type: 'message' } })).toBeNull();
    expect(await code(q('UPDATE web_forms SET after_submit_media_id=$2 WHERE id=$1', [form.id, foreign]))).toMatch(/web_forms_after_submit_media_fkey/);
    for (const set of ["after_submit='url'", "after_submit='page'", "after_submit='url', after_submit_media_id=NULL, after_submit_url='http://example.com'", "after_submit='message'"])
      expect(await code(q(`UPDATE web_forms SET ${set} WHERE id=$1`, [form.id])), set).toMatch(/web_forms_after_submit_check/);
  });

  it('tells the address with the finish only', async () => {
    const form = await liveForm({ type: 'url', url: ADDRESS });
    const shown = await formRoute(new Request(`${ORIGIN}/api/public/forms/${form.public_key}`, { headers: { 'x-forwarded-for': '203.0.113.60' } }), at(form.public_key));
    expect(Object.keys(await shown.json())).toEqual(['name', 'definition', 'success_message']);
    const opened = await post(draftRoute, form.public_key, {});
    expect(JSON.stringify(opened)).not.toContain('example.com');
    const step = { token: opened.token, screen: 0, answers: { [form.field]: 'Asha' } };
    expect(await post(stepRoute, form.public_key, step)).toEqual({ step: 1, finished: false });
    expect(await post(stepRoute, form.public_key, { ...step, finish: true, website: 'http://spam' })).toEqual({ step: 1, finished: true });
    // The address exactly as saved: no answer, token or ref in it.
    expect(await post(stepRoute, form.public_key, { ...step, finish: true })).toEqual({ step: 1, finished: true, after: { type: 'url', url: ADDRESS } });
    expect(await post(stepRoute, form.public_key, { ...step, finish: true })).toEqual({ code: 'finished' });
  });

  it('gives the file with the finish only, as an attachment, through a link of this form that ends', async () => {
    const file = await media(A, 'Preisliste "2027" बिल.pdf');
    const form = await liveForm({ type: 'file', media_id: file }), other = await liveForm({ type: 'file', media_id: file });
    expect(await finish(form, { website: 'x' })).toEqual({ step: 1, finished: true });
    const { after } = await finish(form);
    expect(after).toEqual({ type: 'file', name: 'Preisliste "2027" बिल.pdf', url: expect.stringMatching(new RegExp(`^/api/public/forms/${form.public_key}/file\\?t=[\\w-]+\\.[\\w-]+$`)) });

    stored.keys.length = 0;
    for (let press = 0; press < 2; press += 1) {
      const res = await download(form.public_key, after!.url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('the file');
      expect(Object.fromEntries(res.headers)).toMatchObject({
        'content-type': 'application/pdf', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; sandbox",
        'content-disposition': `attachment; filename="Preisliste _2027_ ___.pdf"; filename*=UTF-8''Preisliste%20%222027%22%20%E0%A4%AC%E0%A4%BF%E0%A4%B2.pdf`,
      });
    }
    expect(stored.keys).toHaveLength(2);
    // Downloads are counted apart: with theirs used up the form itself still opens.
    const original = WEB_FORM_LIMITS.formFile;
    Object.assign(WEB_FORM_LIMITS, { formFile: { limit: 1, windowMs: 60_000 } });
    try {
      expect((await download(form.public_key, after!.url)).status).toBe(429);
      expect((await formRoute(new Request(`${ORIGIN}/api/public/forms/${form.public_key}`, { headers: { 'x-forwarded-for': '203.0.113.60' } }), at(form.public_key))).status).toBe(200);
    } finally { Object.assign(WEB_FORM_LIMITS, { formFile: original }); }
    // HEAD: the same headers, and the stored file is never opened.
    const head = await fileRoute(new Request(new URL(after!.url, ORIGIN), { method: 'HEAD', headers: { 'x-forwarded-for': '203.0.113.60' } }), at(form.public_key));
    expect([head.status, head.body, head.headers.get('content-type')]).toEqual([200, null, 'application/pdf']);
    expect(stored.keys).toHaveLength(2);

    stored.keys.length = 0;
    const path = (t: string) => `/api/public/forms/${form.public_key}/file?t=${t}`;
    const refused = async (address: string, key = form.public_key) => { const res = await download(key, address); return [res.status, res.headers.get('content-type')]; };
    const html = 'text/html; charset=utf-8';
    expect(await refused(path(''))).toEqual([404, html]);
    expect(await refused(path(signFormFile(form.id, await media(A, 'Other.pdf'))))).toEqual([404, html]);
    expect(await refused(after!.url, other.public_key)).toEqual([404, html]);
    expect(await refused(path(signFormFile(form.id, file, new Date(Date.now() - FILE_LINK_TTL_S * 1000 - 1000))))).toEqual([410, html]);
    await q("UPDATE account_subscriptions SET status='suspended' WHERE account_id=$1", [A]);
    try { expect(await refused(after!.url)).toEqual([404, html]); } finally { await q("UPDATE account_subscriptions SET status='active' WHERE account_id=$1", [A]); }
    await updateWebForm(admin, form.id, { status: 'closed' });
    expect(await refused(after!.url)).toEqual([404, html]);
    await updateWebForm(admin, form.id, { status: 'live', after_submit: { type: 'message' } });
    expect(await refused(after!.url)).toEqual([404, html]);
    vi.stubEnv('WEB_FORMS_ENABLED', '');
    try { expect((await download(form.public_key, after!.url)).status).toBe(404); } finally { vi.stubEnv('WEB_FORMS_ENABLED', 'true'); }
    expect(stored.keys).toEqual([]);
  });

  it('a file that left the library: the message only, no download, the editor knows, other changes still save', async () => {
    const file = await media(A, 'Guide.pdf');
    const form = await liveForm({ type: 'file', media_id: file });
    const { after } = await finish(form);
    const uses = async () => { const [m] = await q<{ object_key: string }>('SELECT object_key FROM media_objects WHERE id=$1', [file]);
      return withTenant(admin, (tx) => findMediaReferences(tx, A, 'chat-media', m.object_key)); };
    expect(await uses()).toEqual(['web_form']);
    // Something else still needs it: hidden, and from then on the form is no use of it (the chat delete job, the public API).
    await q("UPDATE media_objects SET retain_until=now() + interval '1 day' WHERE id=$1", [file]);
    expect(await withTenant(admin, (tx) => prepareLibraryDelete(tx, A, file, admin))).toEqual({ outcome: 'hidden', references: ['web_form'], retained: true, webForms: ['Signup'] });
    expect(await uses()).toEqual([]);
    expect(await finish(form)).toEqual({ step: 1, finished: true });
    expect((await download(form.public_key, after!.url)).status).toBe(404);
    const gone = { type: 'file', media_id: file, filename: null };
    expect((await getWebForm(admin, form.id))!.after_submit).toEqual(gone);
    expect(await updateWebForm(admin, form.id, { name: 'Still saves', after_submit: { type: 'file', media_id: file } })).toMatchObject({ name: 'Still saves', after_submit: gone });
    // Only a web form names it: deleted for good, by the agent who uploaded it. First the row is marked, then it goes (removeMedia).
    await q('UPDATE media_objects SET in_library=true, retain_until=NULL WHERE id=$1', [file]);
    const uploader = { ...admin, role: 'agent' as const };
    expect(await withTenant(uploader, (tx) => prepareLibraryDelete(tx, A, file, uploader))).toMatchObject({ outcome: 'remove', webForms: ['Still saves'] });
    expect((await getWebForm(admin, form.id))!.after_submit).toEqual(gone);
    expect(await finish(form)).toEqual({ step: 1, finished: true });
    expect(await withTenant(uploader, (tx) => tx.$executeRaw`DELETE FROM media_objects WHERE account_id=${A}::uuid AND id=${file}::uuid`)).toBe(1);
    expect((await getWebForm(admin, form.id))!.after_submit).toEqual({ type: 'file', media_id: null, filename: null });
    expect(await finish(form)).toEqual({ step: 1, finished: true });
    expect(await updateWebForm(admin, form.id, { name: 'And still' })).toMatchObject({ name: 'And still' });
    // A file no form names is really deleted.
    const free = await media(A, 'Free.pdf');
    expect(await withTenant(admin, (tx) => prepareLibraryDelete(tx, A, free, admin))).toEqual({ outcome: 'remove', bucket: 'chat-media', objectKey: expect.any(String) });
  });
});
