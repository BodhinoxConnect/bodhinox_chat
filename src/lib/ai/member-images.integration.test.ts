// AI pictures for a member on PostgreSQL, through the real route, session and row rules: charged once and only for a saved
// picture, one at a time, found again after a lost answer, and never seen by anyone else. The provider and the file
// storage are fakes in memory. Runs against the disposable test database only.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { setRouteHeader } from '@/lib/auth/route-header';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { clearPlatformAiCache } from '@/lib/platform/ai';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const s3 = vi.hoisted(() => ({ files: new Map<string, Uint8Array>(), failPut: false, failDelete: false }));
vi.mock('@aws-sdk/client-s3', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-s3')>()),
  S3Client: class {
    async send(command: { constructor: { name: string }; input: { Key: string; Body?: Uint8Array } }) {
      const { Key, Body } = command.input;
      if (command.constructor.name === 'PutObjectCommand') {
        if (s3.failPut) throw new Error('storage is down');
        s3.files.set(Key, Body!);
      } else if (command.constructor.name === 'DeleteObjectCommand') {
        if (s3.failDelete) throw new Error('storage is down');
        s3.files.delete(Key);
      }
      else return { Body: { transformToByteArray: async () => s3.files.get(Key)! } };
      return {};
    }
  },
}));

interface Answer { status: number; code?: string; image: { id: string; media_id: string; url: string; prompt: string; size: string; created_at: string } }
interface Page { images: Answer['image'][]; next_cursor: string | null; sizes: string[] }

/** The start of a PNG of this width and height. */
function picture(aspectRatio: string): string {
  const [width, height] = aspectRatio.split(':').map((n) => Number(n) * 512);
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString('base64');
}

describe.skipIf(!fixtureDatabaseUrls())('AI pictures for a member on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let agent: FixtureUser;
  const plan = `images_${randomUUID().slice(0, 8)}`;
  const realFetch = globalThis.fetch;
  /** The provider: what it was asked, and what it does next. */
  let asked: { contents: { parts: Record<string, unknown>[] }[] }[];
  let provider: (body: { generationConfig: { imageConfig: { aspectRatio: string } } }) => Promise<Response>;
  const paint: typeof provider = async (body) =>
    Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: picture(body.generationConfig.imageConfig.aspectRatio) } }] } }] });

  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** As it leaves the proxy: a custom role's level is read from the address. */
  async function send(user: FixtureUser, method: string, path: string, body?: unknown) {
    const request = await signedRequest(user, method, path, body);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    return request;
  }
  async function make(user: FixtureUser, body: unknown = { prompt: 'A red kite', size: 'square' }): Promise<Answer> {
    const { POST } = await import('@/app/api/ai/images/route');
    const response = await callRoute(POST, await send(user, 'POST', '/api/ai/images', body));
    return { status: response.status, ...(await response.json()) };
  }
  async function list(user: FixtureUser, cursor?: string | null): Promise<Page & { status: number; code?: string }> {
    const { GET } = await import('@/app/api/ai/images/route');
    const response = await callRoute(GET, await send(user, 'GET', `/api/ai/images${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`));
    return { status: response.status, ...(await response.json()) };
  }
  /** What was charged, what is still held, and what is stored: [charges, held, rows, files]. */
  async function counts(accountId = pair.a.accountId) {
    const [row] = await q(`SELECT
      (SELECT count(*) FROM usage_events WHERE account_id=$1 AND metric='ai_credit_quarters' AND state='settled')::int AS charged,
      (SELECT count(*) FROM usage_events WHERE account_id=$1 AND state='reserved')::int AS held,
      (SELECT count(*) FROM ai_images WHERE account_id=$1)::int AS rows,
      (SELECT count(*) FROM media_objects WHERE account_id=$1 AND in_library)::int AS media`, [accountId]);
    return [row.charged, row.held, row.rows, row.media, s3.files.size];
  }
  async function addLogo(accountId: string, type = 'image/png'): Promise<string> {
    const key = `account-${accountId}/library/${randomUUID()}.png`;
    s3.files.set(`${accountId}/chat-media/${key}`, Buffer.from('LOGO'));
    return (await q(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,in_library) VALUES($1,'chat-media',$2,$3,4,true) RETURNING id`,
      [accountId, key, type]))[0].id;
  }

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'ai-images' });
    agent = pair.a.users.agent;
    await q('INSERT INTO plans(id,name,features,limits) VALUES($1,$2,$3,$4)', [plan, 'Images', '{"ai_assistant":true}', '{"ai_messages":100,"storage_bytes":20000000}']);
  }, 120_000);
  beforeEach(async () => {
    for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'https://test-only.invalid');
    vi.stubEnv('AI_MEMBER_IMAGES_ENABLED', 'true');
    vi.stubEnv('AI_ENABLED', '');
    vi.stubEnv('GEMINI_API_KEY', 'provider-test-key');
    asked = [];
    provider = paint;
    s3.files.clear();
    s3.failPut = false;
    s3.failDelete = false;
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) return realFetch(url, init);
      const body = JSON.parse(String(init?.body));
      asked.push(body);
      return provider(body);
    });
    const ids = [pair.a.accountId, pair.b.accountId];
    for (const table of ['media_objects', 'ai_images', 'usage_events', 'usage_counters', 'account_subscriptions', 'role_permission_restrictions'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [ids]);
    await q('DELETE FROM auth_rate_limits');
    await q('INSERT INTO account_subscriptions(account_id,plan_id) SELECT unnest($1::uuid[]), $2', [ids, plan]);
    // Gemini runs on the server's key, so a picture costs AI credits here; a workspace's own key costs none.
    await q("UPDATE ai_configs SET provider='gemini', key_mode='own', is_active=true WHERE account_id=ANY($1::uuid[])", [ids]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await q('DELETE FROM plans WHERE id=$1', [plan]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it.each([['square', 1], ['portrait', 2 / 3], ['wide', 3 / 2]] as const)('makes a %s picture, saves it and charges it once', async (size, shape) => {
    const made = await make(agent, { prompt: '  A red kite ', size, product_note: 'Cotton' });
    expect(made).toMatchObject({ status: 201, image: { prompt: 'A red kite', size } });
    const { image } = made;
    const [media] = await q('SELECT object_key, content_type, in_library, uploaded_by, byte_size::int FROM media_objects WHERE id=$1', [image.media_id]);
    expect(media).toMatchObject({ content_type: 'image/png', in_library: true, uploaded_by: agent.userId, byte_size: 33 });
    expect(image.url).toBe(`/api/media/object?${new URLSearchParams({ bucket: 'chat-media', key: media.object_key })}`);
    const file = Buffer.from(s3.files.get(`${pair.a.accountId}/chat-media/${media.object_key}`)!);
    expect(file.readUInt32BE(16) / file.readUInt32BE(20)).toBeCloseTo(shape);
    expect(await counts()).toEqual([1, 0, 1, 1, 1]);
    const page = await list(agent);
    expect(page).toMatchObject({ status: 200, next_cursor: null, sizes: ['square', 'portrait', 'wide'] });
    expect(page.images).toEqual([{ ...image, created_at: expect.any(String) }]);
    expect(Date.parse(page.images[0].created_at)).toBe(Date.parse(image.created_at));
  });

  it('charges and keeps nothing when the picture is not made or not saved', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const say = (status: number, body: unknown = {}) => async () => Response.json(body, { status });
    const cases: [typeof provider, number, string][] = [
      [say(500), 502, 'image_failed'], [say(400), 422, 'image_refused'], [say(429), 429, 'rate_limited'],
      // Never 401: a client would renew its sign-in and send the request again.
      [say(401), 400, 'ai_not_configured'],
      [say(200, { candidates: [] }), 502, 'image_failed'],
      [async () => { throw new DOMException('The operation timed out', 'TimeoutError'); }, 502, 'image_failed'],
      // Larger than the library takes.
      [say(200, { candidates: [{ content: { parts: [{ inlineData: { data: Buffer.concat([Buffer.from(picture('1:1'), 'base64'), Buffer.alloc(6_000_000)]).toString('base64') } }] } }] }), 502, 'image_failed'],
    ];
    for (const [act, status, code] of cases) {
      provider = act;
      expect(await make(agent, { prompt: 'secret kite', size: 'square' })).toMatchObject({ status, code });
      expect(await counts(), code).toEqual([0, 0, 0, 0, 0]);
    }
    provider = paint;
    s3.failPut = true;
    expect(await make(agent)).toMatchObject({ status: 502, code: 'image_failed' });
    expect(await counts()).toEqual([0, 0, 0, 0, 0]);
    s3.failPut = false;
    // Saved, but the last step fails: the file goes too.
    provider = async (body) => { await q('DELETE FROM ai_images WHERE account_id=$1', [pair.a.accountId]); return paint(body); };
    expect(await make(agent)).toMatchObject({ status: 502, code: 'image_failed' });
    expect(await counts()).toEqual([0, 0, 0, 0, 0]);
    // A file that cannot be removed is still not charged, and is written down.
    s3.failDelete = true;
    expect(await make(agent)).toMatchObject({ status: 502, code: 'image_failed' });
    expect((await counts()).slice(0, 3)).toEqual([0, 0, 0]);
    expect(JSON.stringify([log.mock.calls, info.mock.calls])).toContain('file_remove_failed');
    s3.failDelete = false;
    s3.files.clear();
    await q('DELETE FROM media_objects WHERE account_id=$1', [pair.a.accountId]);
    expect(JSON.stringify([log.mock.calls, info.mock.calls])).not.toMatch(/secret|kite|iVBOR/);
    provider = paint;
    expect((await make(agent)).status).toBe(201);
    expect(await counts()).toEqual([1, 0, 1, 1, 1]);
  });

  it('refuses before the provider when AI messages or storage are used up', async () => {
    await q("UPDATE plans SET limits='{\"ai_messages\":0,\"storage_bytes\":20000000}' WHERE id=$1", [plan]);
    try {
      expect(await make(agent)).toMatchObject({ status: 402, code: 'plan_limit' });
      await q("UPDATE plans SET limits='{\"ai_messages\":100,\"storage_bytes\":0}' WHERE id=$1", [plan]);
      expect(await make(agent)).toMatchObject({ status: 402, code: 'plan_limit' });
      // Some room, but one byte too little for the largest picture.
      await q("UPDATE plans SET limits='{\"ai_messages\":100,\"storage_bytes\":5242879}' WHERE id=$1", [plan]);
      expect(await make(agent)).toMatchObject({ status: 402, code: 'plan_limit' });
      expect(asked).toEqual([]);
      expect(await counts()).toEqual([0, 0, 0, 0, 0]);
    } finally {
      await q("UPDATE plans SET limits='{\"ai_messages\":100,\"storage_bytes\":20000000}' WHERE id=$1", [plan]);
    }
  });

  it('a double tap makes and charges one picture; another member is not held up', async () => {
    let finish = () => undefined as void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    provider = async (body) => { await wait; return paint(body); };
    const taps = [make(agent), make(agent)];
    const refused = await Promise.race(taps);
    expect(refused).toMatchObject({ status: 409, code: 'image_in_progress' });
    const other = make(pair.a.users.admin);
    await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 20_000 });
    // Not in the list before it is there.
    expect((await list(agent)).images).toEqual([]);
    finish();
    expect((await Promise.all(taps)).map((a) => a.status).sort()).toEqual([201, 409]);
    expect((await other).status).toBe(201);
    expect(asked).toHaveLength(2);
    expect(await counts()).toEqual([2, 0, 2, 2, 2]);
    expect((await make(agent)).status).toBe(201);
  });

  it('a lost answer: the picture is finished, charged once and found by its words and size', async () => {
    const { POST } = await import('@/app/api/ai/images/route');
    let finish = () => undefined as void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    provider = async (body) => { await wait; return paint(body); };
    const phone = new AbortController();
    const signed = await signedRequest(agent, 'POST', '/api/ai/images', { prompt: 'A lost kite', size: 'wide' });
    const work = callRoute(POST, new Request(signed, { signal: phone.signal }));
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 20_000 });
    phone.abort();
    finish();
    await work;
    expect((await list(agent)).images).toMatchObject([{ prompt: 'A lost kite', size: 'wide' }]);
    expect(await counts()).toEqual([1, 0, 1, 1, 1]);
  });

  it('a request that died holds the member up for a few minutes only', async () => {
    await q("INSERT INTO ai_images(account_id,user_id,prompt,size,created_at) VALUES($1,$2,'died','square',now()-interval '4 minutes')", [pair.a.accountId, agent.userId]);
    expect((await make(agent)).code).toBe('image_in_progress');
    expect(asked).toEqual([]);
    await q("UPDATE ai_images SET created_at=now()-interval '6 minutes' WHERE account_id=$1", [pair.a.accountId]);
    expect((await make(agent)).status).toBe(201);
    expect((await list(agent)).images.map((i) => i.prompt)).toEqual(['A red kite']);
  });

  it('uses a logo of this workspace only', async () => {
    const [mine, theirs, gif] = [await addLogo(pair.a.accountId), await addLogo(pair.b.accountId), await addLogo(pair.a.accountId, 'image/gif')];
    const body = { prompt: 'A red kite', size: 'square' };
    expect(await make(agent, { ...body, logo_media_id: theirs })).toMatchObject({ status: 404, code: 'not_found' });
    expect(await make(agent, { ...body, logo_media_id: gif })).toMatchObject({ status: 400, code: 'logo_not_supported' });
    expect(asked).toEqual([]);
    expect((await counts()).slice(0, 3)).toEqual([0, 0, 0]);
    expect((await make(agent, { ...body, logo_media_id: mine })).status).toBe(201);
    expect(asked[0].contents[0].parts[0]).toEqual({ inlineData: { mimeType: 'image/png', data: Buffer.from('LOGO').toString('base64') } });
  });

  it('refuses a wrong request, an unknown size, a provider without pictures and the platform\'s own key', async () => {
    const ok = { prompt: 'A red kite', size: 'square' };
    for (const body of [null, {}, { ...ok, prompt: ' ' }, { ...ok, prompt: 'x'.repeat(1001) }, { prompt: 'x' }, { ...ok, product_note: 'x'.repeat(301) },
      { ...ok, product_note: 5 }, { ...ok, logo_media_id: 'logo' }, { ...ok, prompt: 'a\0b' }])
      expect(await make(agent, body), JSON.stringify(body)?.slice(0, 60)).toMatchObject({ status: 400, code: 'invalid_request' });
    expect(await make(agent, { ...ok, size: 'tall' })).toMatchObject({ status: 400, code: 'size_not_supported' });
    await q("UPDATE ai_configs SET key_mode='managed' WHERE account_id=$1", [pair.a.accountId]);
    await q("DELETE FROM platform_ai_settings WHERE kind='chat'");
    await q(`INSERT INTO platform_ai_settings(kind,provider,model,api_key,key_hint,status,key_changed_at,updated_by)
      VALUES('chat','openai','platform-test-model',$1,'test','active',now(),'ops@example.invalid')`, [encrypt('platform-test-key')]);
    clearPlatformAiCache();
    expect(await make(agent, ok)).toMatchObject({ status: 400, code: 'image_not_supported' });
    expect((await list(agent)).sizes).toEqual([]);
    await q("UPDATE ai_configs SET key_mode='own', is_active=false WHERE account_id=$1", [pair.a.accountId]);
    expect(await make(agent, ok)).toMatchObject({ status: 400, code: 'ai_not_configured' });
    expect(await list(agent)).toMatchObject({ status: 200, sizes: [] });
    expect(asked).toEqual([]);
    expect(await counts()).toEqual([0, 0, 0, 0, 0]);
    await q("DELETE FROM platform_ai_settings WHERE kind='chat'");
    clearPlatformAiCache();
  });

  it('is closed to viewers, to a role without ai.assist, and to everyone while switched off', async () => {
    const closed = { status: 403, code: 'forbidden' };
    expect(await make(pair.a.users.viewer)).toMatchObject(closed);
    expect(await list(pair.a.users.viewer)).toMatchObject(closed);
    await q("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'agent','ai.assist')", [pair.a.accountId]);
    expect(await make(agent)).toMatchObject(closed);
    for (const [name, value] of [['AI_MEMBER_IMAGES_ENABLED', ''], ['AI_ENABLED', 'false'], ['S3_BUCKET', '']]) {
      vi.stubEnv('AI_MEMBER_IMAGES_ENABLED', 'true');
      vi.stubEnv(name, value);
      expect(await make(pair.a.users.owner), name).toMatchObject({ status: 404, code: 'ai_images_disabled' });
      expect(await list(pair.a.users.owner), name).toMatchObject({ status: 404, code: 'ai_images_disabled' });
      vi.stubEnv(name, name === 'S3_BUCKET' ? 'bucket' : '');
    }
    expect(asked).toEqual([]);
  });

  it('follows a custom role: its level in chats and the features taken away, whatever its AI level', async () => {
    const { GET } = await import('@/app/api/account/mobile-config/route');
    const { accountId } = pair.a;
    /** Whether the member may make a picture, as the route and as the phone app's settings say it. */
    async function may(access: Record<string, string>, restricted: string[] = [], base = 'agent') {
      const [role] = await q('INSERT INTO account_roles(account_id,name,base_role,access,restricted_permissions) VALUES($1,$2,$3,$4,$5) RETURNING id',
        [accountId, `Role ${randomUUID().slice(0, 8)}`, base, JSON.stringify(access), restricted]);
      const standing = access.chats === 'agent' ? 'agent' : 'viewer';
      await q('UPDATE account_memberships SET role=$3, custom_role_id=$4 WHERE account_id=$1 AND user_id=$2', [accountId, agent.userId, standing, role.id]);
      clearSessionCacheForTests();
      const { features } = await (await callRoute(GET, await send(agent, 'GET', '/api/account/mobile-config'))).json();
      const [made, listed] = [await make(agent), await list(agent)];
      expect(listed.status).toBe(made.status === 201 ? 200 : 403);
      expect(features.create_image).toBe(made.status === 201);
      return made.status;
    }
    try {
      expect(await may({ chats: 'agent', ai: 'none' })).toBe(201);
      expect(await may({ chats: 'agent' }, ['ai.assist'])).toBe(403);
      expect(await may({ chats: 'viewer', ai: 'agent' }, ['ai.assist'])).toBe(403);
      expect(await may({ chats: 'none', ai: 'admin' }, ['ai.assist'], 'admin')).toBe(403);
      expect(asked).toHaveLength(1);
      // What the workspace took away from the base role counts too.
      await q("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'agent','ai.assist')", [accountId]);
      expect(await may({ chats: 'agent' })).toBe(403);
    } finally {
      await q("UPDATE account_memberships SET role='agent', custom_role_id=NULL WHERE account_id=$1 AND user_id=$2", [accountId, agent.userId]);
      clearSessionCacheForTests();
    }
  });

  it('gives the pictures page by page, each once', async () => {
    const media = await addLogo(pair.a.accountId);
    // Several share one moment, as rows made in one transaction do.
    await q(`INSERT INTO ai_images(account_id,user_id,media_id,prompt,size,created_at)
      SELECT $1,$2,$3,'p'||n,'square',now()-(n/10)*interval '1 minute' FROM generate_series(1,65) n`, [pair.a.accountId, agent.userId, media]);
    const seen: string[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const page: Page = await list(agent, cursor);
      seen.push(...page.images.map((i) => i.id));
      sizes.push(page.images.length);
      cursor = page.next_cursor;
    } while (cursor);
    expect(sizes).toEqual([30, 30, 5]);
    expect(new Set(seen).size).toBe(65);
    expect(await list(agent, 'nonsense')).toMatchObject({ status: 400, code: 'invalid_cursor' });
  });

  it('shows a picture to the member who made it only, in the list and through row-level security', async () => {
    const { image } = await make(agent);
    const a = pair.a.accountId, admin = pair.a.users.admin, stranger = pair.b.users.owner;
    for (const user of [admin, stranger]) {
      expect((await list(user)).images).toEqual([]);
      expect(await withTenant(user.context, (tx) => tx.$queryRaw`SELECT id FROM ai_images`)).toEqual([]);
      expect(await withTenant(user.context, (tx) => tx.$executeRaw`DELETE FROM ai_images`)).toBe(0);
    }
    // No row for somebody else, for another workspace or by a viewer; a finished one is not changed or removed.
    const insert = (user: FixtureUser, account: string, member: string) => withTenant(user.context, (tx) =>
      tx.$executeRaw`INSERT INTO ai_images(account_id,user_id,prompt,size) VALUES(${account}::uuid,${member}::uuid,'x','square')`);
    await expect(insert(admin, a, agent.userId)).rejects.toThrow(/row-level security/);
    await expect(insert(stranger, a, stranger.userId)).rejects.toThrow(/row-level security/);
    await expect(insert(pair.a.users.viewer, a, pair.a.users.viewer.userId)).rejects.toThrow(/row-level security/);
    expect(await withTenant(agent.context, (tx) => tx.$executeRaw`UPDATE ai_images SET created_at=now()`)).toBe(0);
    expect(await withTenant(agent.context, (tx) => tx.$executeRaw`DELETE FROM ai_images`)).toBe(0);
    await expect(withTenant(agent.context, (tx) => tx.$executeRaw`UPDATE ai_images SET prompt='y'`)).rejects.toThrow(/permission denied/);
    // A file of another workspace never becomes this member's picture.
    const theirs = await addLogo(pair.b.accountId);
    await insert(agent, a, agent.userId);
    await expect(withTenant(agent.context, (tx) => tx.$executeRaw`UPDATE ai_images SET media_id=${theirs}::uuid WHERE media_id IS NULL`)).rejects.toThrow(/foreign key/);
    expect((await list(agent)).images.map((i) => i.id)).toEqual([image.id]);
  });

  it('forgets a picture with its file, and with the membership', async () => {
    const { image } = await make(agent);
    const { DELETE } = await import('@/app/api/media/library/[id]/route');
    const response = await callRoute(DELETE, await signedRequest(agent, 'DELETE', `/api/media/library/${image.media_id}`), { id: image.media_id });
    expect(response.status).toBe(200);
    expect((await list(agent)).images).toEqual([]);
    expect(await q('SELECT 1 FROM ai_images WHERE account_id=$1', [pair.a.accountId])).toEqual([]);

    const admin = pair.a.users.admin;
    const kept = (await make(admin)).image;
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, admin.userId]);
    expect(await q('SELECT 1 FROM ai_images WHERE account_id=$1', [pair.a.accountId])).toEqual([]);
    expect(await q('SELECT 1 FROM media_objects WHERE id=$1', [kept.media_id])).toHaveLength(1);
  });
});
