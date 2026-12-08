/// <reference types="vite/client" />
// Khaga Support files, screenshots and page-note drafts on PostgreSQL through the real routes (plan
// §3, §8, §10.2), with object storage replaced by an in-memory store: uploads are sniffed (415 on a
// mismatch, SVG refused) and images re-encoded (EXIF gone); a draft is readable by its uploader only;
// a sent file follows its thread's visibility (owners and admins yes, other members and other
// workspaces no); download headers never let a file run; drafts are private even from owners; a
// message takes drafts and files in one transaction or not at all; six screenshot notes go as two messages
// (5, then 1) to one handed-off thread; the 30-draft limit holds; the
// retention sweep removes old drafts and files (objects first); and workspace deletion removes rows.
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/support/khaga', () => ({ answerWithKhaga: async () => ({ body: 'See the help.', notice: 'no_answer', articleIds: [] }) }));
const store = vi.hoisted(() => ({ objects: new Map<string, { body: Uint8Array; type: string }>(), failPut: false }));
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  storageConfigured: () => true,
  putPrivateObject: async (key: string, body: Uint8Array, type: string) => {
    if (store.failPut) throw new Error('S3 down');
    if (store.objects.has(key)) throw new Error('exists');
    store.objects.set(key, { body, type });
  },
  getPrivateObject: async (key: string) => {
    const object = store.objects.get(key);
    if (!object) throw new Error('NoSuchKey');
    return { body: new Blob([Buffer.from(object.body)]).stream(), size: object.body.byteLength };
  },
  deletePrivateObjects: async (keys: string[]) => { for (const key of keys) store.objects.delete(key); },
}));

import * as attachments from '@/app/api/support/attachments/route';
import * as attachment from '@/app/api/support/attachments/[id]/route';
import * as drafts from '@/app/api/support/drafts/route';
import * as draft from '@/app/api/support/drafts/[id]/route';
import * as conversations from '@/app/api/support/conversations/route';
import * as messages from '@/app/api/support/conversations/[id]/messages/route';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';

const databases = fixtureDatabaseUrls();
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- route bodies in a test
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function send(t: TenantFixture, role: FixtureRole, handler: unknown, method: string, url: string, body?: unknown,
  params: Record<string, string> = {}): Promise<{ status: number; json: Json; response: Response }> {
  const response = await callRoute(handler as Handler, await signedRequest(t.users[role], method, url, body), params);
  const type = response.headers.get('content-type') ?? '';
  return { status: response.status, json: type.includes('json') ? await response.json() : {}, response };
}

async function upload(t: TenantFixture, role: FixtureRole, file: { bytes: Uint8Array | Buffer; name: string; type: string },
  kind?: 'file' | 'screenshot', opts: { omitCsrf?: boolean } = {}): Promise<{ status: number; json: Json }> {
  const signed = await signedRequest(t.users[role], 'POST', '/api/support/attachments', undefined, opts);
  const form = new FormData();
  form.set('file', new File([Buffer.from(file.bytes)], file.name, { type: file.type }));
  if (kind) form.set('kind', kind);
  const request = new Request(signed.url, { method: 'POST', headers: signed.headers, body: form });
  const response = await callRoute(attachments.POST as unknown as Handler, request);
  return { status: response.status, json: await response.json() };
}

const getFile = (t: TenantFixture, role: FixtureRole, id: string) =>
  send(t, role, attachment.GET, 'GET', `/api/support/attachments/${id}`, undefined, { id });

const note = (extra: Record<string, unknown> = {}) => ({ path: '/inbox', selector: 'main > section', element: { tag: 'section', role: 'region', label: 'Chats' },
  note: 'The list is empty', rect: { x: 0, y: 0, width: 400, height: 300 }, viewport: { width: 1280, height: 800 }, ...extra });

describe.skipIf(!databases)('Khaga Support files and drafts on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  let jpeg: Buffer;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'support-files' });
    ({ a, b } = pair);
    jpeg = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#2266aa' } }).jpeg()
      .withExif({ IFD0: { Artist: 'Customer Name' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 58/1 0/1' } }).toBuffer();
  }, 60000);
  beforeEach(() => { vi.stubEnv('KHAGA_SUPPORT_ENABLED', 'true'); store.failPut = false; });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('stores an image re-encoded without EXIF, readable by its uploader with safe headers', async () => {
    const up = await upload(a, 'agent', { bytes: jpeg, name: 'C:\\shots\\photo.jpg', type: 'image/jpeg' });
    expect(up.status).toBe(201);
    expect(up.json.attachment).toMatchObject({ kind: 'file', name: 'photo.jpg', mime: 'image/jpeg', width: 40, height: 30, scanState: 'not_scanned' });
    const [stored] = [...store.objects.entries()].filter(([key]) => key.endsWith(up.json.attachment.id));
    expect(stored[0]).toBe(`${a.accountId}/support-files/account-${a.accountId}/support/drafts/${a.users.agent.userId}/${up.json.attachment.id}`);
    expect((await sharp(Buffer.from(stored[1].body)).metadata()).exif).toBeUndefined();
    expect(Buffer.from(stored[1].body).includes(Buffer.from('Customer Name'))).toBe(false);

    const read = await getFile(a, 'agent', up.json.attachment.id);
    expect(read.status).toBe(200);
    expect(Object.fromEntries(['content-type', 'x-content-type-options', 'content-security-policy', 'cache-control', 'content-disposition']
      .map((h) => [h, read.response.headers.get(h)]))).toEqual({
      'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'private, no-store', 'content-disposition': `inline; filename="photo.jpg"; filename*=UTF-8''photo.jpg`,
    });
    // A draft is the uploader's alone: an owner of the same workspace and another workspace get 404.
    expect((await getFile(a, 'owner', up.json.attachment.id)).status).toBe(404);
    expect((await getFile(b, 'owner', up.json.attachment.id)).status).toBe(404);
    expect((await send(a, 'agent', attachments.GET, 'GET', '/api/support/attachments')).json.attachments.map((x: Json) => x.id))
      .toContain(up.json.attachment.id);
    expect((await send(a, 'owner', attachments.GET, 'GET', '/api/support/attachments')).json.attachments).toEqual([]);
  });

  it('refuses a sniff mismatch (415), SVG and HTML (415), oversize and a missing CSRF header, and stores nothing', async () => {
    const before = store.objects.size;
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n');
    expect(await upload(a, 'agent', { bytes: pdf, name: 'shot.png', type: 'image/png' })).toMatchObject({ status: 415, json: { code: 'type_mismatch' } });
    expect(await upload(a, 'agent', { bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), name: 'logo.svg', type: 'image/svg+xml' }))
      .toMatchObject({ status: 415, json: { code: 'unsupported_type' } });
    expect(await upload(a, 'agent', { bytes: Buffer.from('<html><script>1</script></html>'), name: 'notes.txt', type: 'text/plain' }))
      .toMatchObject({ status: 415, json: { code: 'type_mismatch' } });
    expect((await upload(a, 'agent', { bytes: Buffer.alloc(10 * 1024 * 1024 + 1, 0x41), name: 'big.txt', type: 'text/plain' })).status).toBe(413);
    expect((await upload(a, 'agent', { bytes: pdf, name: 'doc.pdf', type: 'application/pdf' }, 'file', { omitCsrf: true })).status).toBe(403);
    expect(store.objects.size).toBe(before);
  });

  it('serves documents as downloads', async () => {
    const up = await upload(a, 'agent', { bytes: Buffer.from('%PDF-1.7\nhello'), name: 'Invoice "May".pdf', type: 'application/pdf' });
    expect(up.status).toBe(201);
    const read = await getFile(a, 'agent', up.json.attachment.id);
    expect(read.response.headers.get('content-disposition')).toMatch(/^attachment; filename="Invoice May.pdf"/);
    expect(await read.response.text()).toBe('%PDF-1.7\nhello');
  });

  it('removes the draft row when the store fails', async () => {
    store.failPut = true;
    const before = await fixtureOwnerPool().query('SELECT count(*)::int AS n FROM support_attachments WHERE account_id=$1', [a.accountId]);
    expect((await upload(a, 'agent', { bytes: Buffer.from('%PDF-1.7\n'), name: 'x.pdf', type: 'application/pdf' })).status).toBe(503);
    const after = await fixtureOwnerPool().query('SELECT count(*)::int AS n FROM support_attachments WHERE account_id=$1', [a.accountId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('keeps page-note drafts private to their author, even from owners and admins', async () => {
    const shot = await upload(a, 'agent', { bytes: await sharp({ create: { width: 2400, height: 1600, channels: 3, background: '#fff' } }).png().toBuffer(),
      name: 'screen.png', type: 'image/png' }, 'screenshot');
    expect(shot.json.attachment).toMatchObject({ kind: 'screenshot', mime: 'image/webp', name: 'screen.webp' });
    expect(shot.json.attachment.width).toBeLessThanOrEqual(1600);
    const created = await send(a, 'agent', drafts.POST, 'POST', '/api/support/drafts', note({ screenshotId: shot.json.attachment.id }));
    expect(created.status).toBe(201);
    const id = created.json.draft.id as string;
    expect((await send(a, 'agent', drafts.GET, 'GET', '/api/support/drafts')).json.drafts.map((d: Json) => d.id)).toEqual([id]);
    for (const role of ['owner', 'admin'] as const) {
      expect((await send(a, role, drafts.GET, 'GET', '/api/support/drafts')).json.drafts).toEqual([]);
      expect((await send(a, role, draft.PATCH, 'PATCH', `/api/support/drafts/${id}`, { note: 'Taken over' }, { id })).status).toBe(404);
      expect((await send(a, role, draft.DELETE, 'DELETE', `/api/support/drafts/${id}`, undefined, { id })).status).toBe(404);
      // Another member's draft screenshot cannot be borrowed either.
      expect((await send(a, role, drafts.POST, 'POST', '/api/support/drafts', note({ screenshotId: shot.json.attachment.id }))).status).toBe(400);
    }
    expect((await send(b, 'owner', draft.DELETE, 'DELETE', `/api/support/drafts/${id}`, undefined, { id })).status).toBe(404);
    const edited = await send(a, 'agent', draft.PATCH, 'PATCH', `/api/support/drafts/${id}`, { note: 'Still empty' }, { id });
    expect(edited.json.draft).toMatchObject({ note: 'Still empty', screenshotId: shot.json.attachment.id });
    expect((await fixtureOwnerPool().query('SELECT note FROM support_drafts WHERE id=$1', [id])).rows[0].note).toBe('Still empty');
  });

  it("keeps a page note's location fields, cleaned, and the message that takes it carries them", async () => {
    const where = {
      location: { area: 'inbox.thread', crumbs: ['Bodhinox Connect', 'Inbox', 'Conversation', 'section'], files: ['src/components/inbox/message-thread.tsx'],
        route: '/inbox', query: {}, tab: null, dialog: 'priya@example.com', secret: 'x' },
      page: { build: null, theme: 'light', locale: 'en', device: 'phone', role: 'agent' },
      report: { kind: 'question', did: null, expected: null, happened: 'Nothing loads' },
    };
    const created = await send(a, 'agent', drafts.POST, 'POST', '/api/support/drafts', note(where));
    expect(created.status).toBe(201);
    const id = created.json.draft.id as string;
    const location = { ...where.location, dialog: null } as Record<string, unknown>;
    delete location.secret;
    expect(created.json.draft.details).toEqual({ location, page: where.page, report: where.report });
    const stored = (await fixtureOwnerPool().query('SELECT details FROM support_drafts WHERE id=$1', [id])).rows[0].details;
    expect(JSON.stringify(stored)).not.toContain('priya');
    const sent = await send(a, 'agent', conversations.POST, 'POST', '/api/support/conversations', { message: 'Where is it?', draftIds: [id] });
    expect(sent.status).toBeLessThan(300);
    const thread = await fixtureOwnerPool().query('SELECT annotations FROM support_messages WHERE conversation_id=$1 AND author=$2',
      [sent.json.id, 'member']);
    expect(thread.rows[0].annotations[0]).toMatchObject({ location, page: where.page, report: where.report });
  });

  it('sends drafts and files with a message in one transaction; the files then follow the thread', async () => {
    const file = await upload(a, 'agent', { bytes: Buffer.from('error: 42\n'), name: 'app.log', type: '' });
    const notes = (await send(a, 'agent', drafts.GET, 'GET', '/api/support/drafts')).json.drafts as Json[];
    const shotId = notes[0].screenshotId as string;

    // Someone else's draft file refuses the whole message: nothing is written, the drafts stay.
    const foreign = await upload(a, 'admin', { bytes: Buffer.from('x\n'), name: 'a.txt', type: 'text/plain' });
    const refused = await send(a, 'agent', conversations.POST, 'POST', '/api/support/conversations',
      { message: 'With files', attachmentIds: [file.json.attachment.id, foreign.json.attachment.id], draftIds: [notes[0].id] });
    expect(refused).toMatchObject({ status: 400, json: { code: 'invalid' } });
    expect((await send(a, 'agent', drafts.GET, 'GET', '/api/support/drafts')).json.drafts).toHaveLength(1);
    // A screenshot is not a file attachment.
    expect((await send(a, 'agent', conversations.POST, 'POST', '/api/support/conversations',
      { message: 'Wrong kind', attachmentIds: [shotId] })).status).toBe(400);

    const sent = await send(a, 'agent', conversations.POST, 'POST', '/api/support/conversations',
      { message: 'With files', attachmentIds: [file.json.attachment.id], draftIds: [notes[0].id] });
    expect(sent.status).toBe(201);
    const thread = sent.json.thread;
    const first = thread.messages[0];
    expect(first.annotations).toEqual([expect.objectContaining({ id: notes[0].id, note: 'Still empty', screenshot_id: shotId,
      element: { tag: 'section', role: 'region', label: 'Chats' } })]);
    expect(first.attachments.map((x: Json) => x.id).sort()).toEqual([file.json.attachment.id, shotId].sort());
    expect((await send(a, 'agent', drafts.GET, 'GET', '/api/support/drafts')).json.drafts).toEqual([]);
    const states = await fixtureOwnerPool().query('SELECT state, conversation_id::text FROM support_attachments WHERE id = ANY($1::uuid[])',
      [[file.json.attachment.id, shotId]]);
    expect(states.rows).toEqual([{ state: 'attached', conversation_id: sent.json.id }, { state: 'attached', conversation_id: sent.json.id }]);

    // Attached: the author, owners and admins read it; another member and another workspace do not.
    for (const role of ['agent', 'owner', 'admin'] as const) expect((await getFile(a, role, shotId)).status, role).toBe(200);
    expect((await getFile(a, 'viewer', shotId)).status).toBe(404);
    expect((await getFile(b, 'owner', shotId)).status).toBe(404);
    // A sent file can no longer be deleted or attached again.
    expect((await send(a, 'agent', attachment.DELETE, 'DELETE', `/api/support/attachments/${shotId}`, undefined, { id: shotId })).status).toBe(404);
    expect((await send(a, 'agent', messages.POST, 'POST', `/api/support/conversations/${sent.json.id}/messages`,
      { message: 'Again', attachmentIds: [file.json.attachment.id] }, { id: sent.json.id })).status).toBe(400);
  });

  it('sends six screenshot notes as two messages (5, then 1) to one handed-off thread', async () => {
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#eee' } }).png().toBuffer();
    const ids: string[] = [];
    const shots: string[] = [];
    for (let i = 0; i < 6; i++) {
      const shot = await upload(a, 'admin', { bytes: png, name: 'screen.png', type: 'image/png' }, 'screenshot');
      shots.push(shot.json.attachment.id);
      const created = await send(a, 'admin', drafts.POST, 'POST', '/api/support/drafts',
        note({ note: `Note ${i + 1}`, screenshotId: shot.json.attachment.id, report: { kind: 'bug', did: null, expected: null, happened: null } }));
      ids.push(created.json.draft.id);
    }
    // One message takes at most 5 screenshots: all six at once is refused and nothing moves.
    expect((await send(a, 'admin', conversations.POST, 'POST', '/api/support/conversations',
      { message: 'All six', draftIds: ids, handoff: { topic: 'broken' } })).status).toBe(400);
    const first = await send(a, 'admin', conversations.POST, 'POST', '/api/support/conversations',
      { message: 'Notes 1-5', draftIds: ids.slice(0, 5), clientRef: randomUUID(), handoff: { topic: 'broken' } });
    expect(first.status).toBe(201);
    const id = first.json.id as string;
    expect(first.json.thread.conversation).toMatchObject({ status: 'open', handedOff: true, topic: 'broken' });
    const second = await send(a, 'admin', messages.POST, 'POST', `/api/support/conversations/${id}/messages`,
      { message: 'Note 6', draftIds: ids.slice(5), clientRef: randomUUID() }, { id });
    expect(second.status).toBe(201);
    const attached = await fixtureOwnerPool().query('SELECT count(*)::int AS n FROM support_attachments WHERE id = ANY($1::uuid[]) AND state=$2 AND conversation_id=$3',
      [shots, 'attached', id]);
    expect(attached.rows[0].n).toBe(6);
    expect((await send(a, 'admin', drafts.GET, 'GET', '/api/support/drafts')).json.drafts).toEqual([]);
    const events = await fixtureOwnerPool().query<{ kind: string }>('SELECT kind FROM support_link_outbox WHERE conversation_id=$1 ORDER BY seq', [id]);
    expect(events.rows.map((r) => r.kind)).toEqual(['ticket.created', 'message.created']);
  });

  it('deletes a draft file and its object', async () => {
    const up = await upload(a, 'agent', { bytes: Buffer.from('bye\n'), name: 'x.txt', type: 'text/plain' });
    const id = up.json.attachment.id as string;
    expect((await send(a, 'owner', attachment.DELETE, 'DELETE', `/api/support/attachments/${id}`, undefined, { id })).status).toBe(404);
    expect((await send(b, 'owner', attachment.DELETE, 'DELETE', `/api/support/attachments/${id}`, undefined, { id })).status).toBe(404);
    expect((await send(a, 'agent', attachment.DELETE, 'DELETE', `/api/support/attachments/${id}`, undefined, { id })).status).toBe(200);
    expect([...store.objects.keys()].some((key) => key.endsWith(id))).toBe(false);
    expect((await getFile(a, 'agent', id)).status).toBe(404);
  });

  it('holds the 30-draft limits', async () => {
    const pool = fixtureOwnerPool();
    const user = a.users.viewer.userId;
    for (let i = 0; i < 30; i++) {
      const id = randomUUID();
      await pool.query(`INSERT INTO support_attachments(id,account_id,user_id,kind,name,mime,size,sha256,object_key)
        VALUES($1,$2,$3,'file','f.txt','text/plain',1,$4,$5)`, [id, a.accountId, user, 'a'.repeat(64), `account-${a.accountId}/support/drafts/${user}/${id}`]);
      await pool.query("INSERT INTO support_drafts(account_id,user_id,path,selector,element,note) VALUES($1,$2,'/inbox','main','{\"tag\":\"main\"}','n')",
        [a.accountId, user]);
    }
    expect(await upload(a, 'viewer', { bytes: Buffer.from('x\n'), name: 'x.txt', type: 'text/plain' })).toMatchObject({ status: 409, json: { code: 'draft_limit' } });
    expect((await send(a, 'viewer', drafts.POST, 'POST', '/api/support/drafts', note())).json.code).toBe('draft_limit');
  });

  it('sweeps old drafts and files, and files of tickets closed over 12 months ago (objects first)', async () => {
    const pool = fixtureOwnerPool();
    const user = a.users.viewer.userId;
    const old = (await pool.query<{ id: string; object_key: string }>(`SELECT id::text, object_key FROM support_attachments
      WHERE account_id=$1 AND user_id=$2 LIMIT 1`, [a.accountId, user])).rows[0];
    store.objects.set(`${a.accountId}/support-files/${old.object_key}`, { body: new Uint8Array([1]), type: 'text/plain' });
    await pool.query("UPDATE support_attachments SET created_at = now() - interval '31 days' WHERE account_id=$1 AND user_id=$2", [a.accountId, user]);
    await pool.query("UPDATE support_drafts SET created_at = now() - interval '31 days' WHERE account_id=$1 AND user_id=$2", [a.accountId, user]);
    // A sent file whose ticket closed 13 months ago, and one closed last month (kept).
    const sent = await pool.query<{ id: string; conversation_id: string }>(`SELECT id::text, conversation_id::text FROM support_attachments
      WHERE account_id=$1 AND state='attached' LIMIT 1`, [a.accountId]);
    await pool.query("UPDATE support_conversations SET closed_at = now() - interval '13 months' WHERE id=$1", [sent.rows[0].conversation_id]);
    const result = await runDataRetentionSweep();
    expect(result.supportFiles).toBeGreaterThanOrEqual(32);
    expect(result.supportDrafts).toBeGreaterThanOrEqual(30);
    expect((await pool.query('SELECT count(*)::int AS n FROM support_attachments WHERE account_id=$1 AND user_id=$2', [a.accountId, user])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM support_drafts WHERE account_id=$1 AND user_id=$2', [a.accountId, user])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM support_attachments WHERE conversation_id=$1', [sent.rows[0].conversation_id])).rows[0].n).toBe(0);
    expect(store.objects.has(`${a.accountId}/support-files/${old.object_key}`)).toBe(false);
    // The agent's fresh drafts and files are kept.
    expect((await pool.query('SELECT count(*)::int AS n FROM support_attachments WHERE account_id=$1 AND user_id=$2', [a.accountId, a.users.agent.userId])).rows[0].n)
      .toBeGreaterThan(0);
  });

  it('removes every support row with the workspace', async () => {
    const extra = await createTenantPair({ label: 'support-delete' });
    const up = await upload(extra.a, 'agent', { bytes: Buffer.from('x\n'), name: 'x.txt', type: 'text/plain' });
    await send(extra.a, 'agent', conversations.POST, 'POST', '/api/support/conversations', { message: 'Bye', attachmentIds: [up.json.attachment.id] });
    await send(extra.a, 'agent', drafts.POST, 'POST', '/api/support/drafts', note());
    await cleanupTenants([extra.a.accountId, extra.b.accountId]);
    for (const table of ['support_conversations', 'support_messages', 'support_attachments', 'support_drafts']) {
      const left = await fixtureOwnerPool().query(`SELECT count(*)::int AS n FROM ${table} WHERE account_id=$1`, [extra.a.accountId]);
      expect(left.rows[0].n, table).toBe(0);
    }
  });
});
