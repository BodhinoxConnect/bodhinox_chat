import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { mediaObjectUrl } from '@/lib/storage/client';
import {
  addToLibrary,
  assertDirectObjectChange,
  findMediaReferences,
  getStorageUsage,
  listLibraryMedia,
  prepareLibraryDelete,
  type MediaListQuery,
} from './media-library';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const accountA = randomUUID(), accountB = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), agent2A = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const asAdmin: TenantContext = { accountId: accountA, userId: adminA, role: 'admin' };
const asAgent: TenantContext = { accountId: accountA, userId: agentA, role: 'agent' };
const asAgent2: TenantContext = { accountId: accountA, userId: agent2A, role: 'agent' };
const asViewer: TenantContext = { accountId: accountA, userId: viewerA, role: 'viewer' };
const asB: TenantContext = { accountId: accountB, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let conversationA = '';

const app = <T>(context: TenantContext, op: Parameters<typeof withTenant<T>>[1]) => withTenant(context, op);
const viewer = (c: TenantContext) => ({ userId: c.userId, role: c.role });
const query = (over: Partial<MediaListQuery> = {}): MediaListQuery => ({ kind: null, q: null, cursor: null, limit: 30, ...over });
const key = (name: string, account: string = accountA) => `account-${account}/library/${seed}-${name}`;

async function media(name: string, type: string, uploader: string, opts: { account?: string; inLibrary?: boolean; size?: number; createdAt?: string } = {}) {
  const account: string = opts.account ?? accountA;
  return (await owner.query(
    `INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size,original_name,in_library,created_at)
     VALUES($1,$2,'chat-media',$3,$4,$5,$6,$7,COALESCE($8::timestamptz, now())) RETURNING id`,
    [account, uploader, key(name, account), type, opts.size ?? 100, name, opts.inLibrary ?? true, opts.createdAt ?? null])).rows[0].id as string;
}
const row = async (id: string) => (await owner.query('SELECT in_library, deleted_at FROM media_objects WHERE id=$1', [id])).rows[0];

describe.skipIf(!ownerUrl || !appUrl)('media library on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Media test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[adminA, agentA, agent2A, viewerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Media A',$2),($3,'Media B',$4)", [accountA, adminA, accountB, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')`,
      [accountA, adminA, agentA, agent2A, viewerA, accountB, ownerB]);
    const contact = (await owner.query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id", [accountA, adminA, `9197${seed}`])).rows[0].id;
    conversationA = (await owner.query('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [accountA, adminA, contact])).rows[0].id;
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, agentA, agent2A, viewerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('lists only this workspace library, filters by kind and search, and pages without gaps', async () => {
    const same = '2026-10-01T10:00:00.000001Z';
    const ids = [
      await media('photo-1.png', 'image/png', agentA, { createdAt: same }),
      await media('photo-2.jpg', 'image/jpeg', agentA, { createdAt: '2026-10-01T10:00:00.000002Z' }),
      await media('photo-3.webp', 'image/webp', agent2A, { createdAt: same }),
      await media('clip.mp4', 'video/mp4', agentA),
      await media('menu 100%.pdf', 'application/pdf', adminA),
    ];
    await media('inbound.png', 'image/png', agentA, { inLibrary: false });
    await media('other.png', 'image/png', ownerB, { account: accountB });

    const all = await app(asViewer, (tx) => listLibraryMedia(tx, accountA, query(), viewer(asViewer)));
    expect(all.items.map((i) => i.id).sort()).toEqual([...ids].sort());
    expect(all.items.every((i) => !i.can_delete)).toBe(true);
    expect(all.items.find((i) => i.kind === 'document')).toMatchObject({ filename: 'menu 100%.pdf', url: mediaObjectUrl('chat-media', key('menu 100%.pdf')) });

    const seen: string[] = [];
    let cursor: MediaListQuery['cursor'] = null;
    for (let page = 0; page < 5; page += 1) {
      const result = await app(asAgent, (tx) => listLibraryMedia(tx, accountA, query({ kind: 'image', limit: 1, cursor }), viewer(asAgent)));
      seen.push(...result.items.map((i) => i.id));
      if (!result.next_cursor) break;
      const decoded: string[] = Buffer.from(result.next_cursor, 'base64url').toString('utf8').split('|');
      cursor = { createdAt: decoded[0], id: decoded[1] };
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen)).toEqual(new Set(ids.slice(0, 3)));

    const docs = await app(asAgent, (tx) => listLibraryMedia(tx, accountA, query({ kind: 'document' }), viewer(asAgent)));
    expect(docs.items.map((i) => i.filename)).toEqual(['menu 100%.pdf']);
    const searched = await app(asAgent, (tx) => listLibraryMedia(tx, accountA, query({ q: '100%' }), viewer(asAgent)));
    expect(searched.items.map((i) => i.filename)).toEqual(['menu 100%.pdf']);
    const own = await app(asAgent, (tx) => listLibraryMedia(tx, accountA, query({ kind: 'video' }), viewer(asAgent)));
    expect(own.items[0].can_delete).toBe(true);

    const foreign = await app(asB, (tx) => listLibraryMedia(tx, accountA, query(), viewer(asB)));
    expect(foreign.items).toEqual([]);
  });

  it('marks a stored object as a library item and meters storage per workspace', async () => {
    await owner.query(`INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size)
      VALUES($1,$2,'chat-media',$3,'image/png',4096)`, [accountA, agentA, key('fresh.png')]);
    const item = await app(asAgent, (tx) => addToLibrary(tx, accountA, key('fresh.png'), 'C:\\x\\Fresh.png', viewer(asAgent)));
    expect(item).toMatchObject({ filename: 'Fresh.png', kind: 'image', byte_size: 4096, uploaded_by: agentA, can_delete: true });
    await expect(app(asB, (tx) => addToLibrary(tx, accountA, key('fresh.png'), 'x', viewer(asB)))).rejects.toMatchObject({ status: 404 });

    const usage = await app(asViewer, (tx) => getStorageUsage(tx, accountA));
    const expected = (await owner.query(`SELECT SUM(byte_size)::int AS used, (SUM(byte_size) FILTER (WHERE in_library))::int AS lib,
      COUNT(*) FILTER (WHERE in_library)::int AS n FROM media_objects WHERE account_id=$1 AND deleted_at IS NULL`, [accountA])).rows[0];
    expect(usage).toEqual({ used_bytes: expected.used, library_bytes: expected.lib, library_count: expected.n, limit_bytes: null });
    expect((await app(asB, (tx) => getStorageUsage(tx, accountB))).used_bytes).toBe(100);
  });

  it('finds recent message, template and quick reply references, ignoring old messages and other workspaces', async () => {
    const recent = await media('sent.png', 'image/png', agentA);
    const old = await media('old.png', 'image/png', agentA);
    const tpl = await media('header.png', 'image/png', agentA);
    const qr = await media('qr.png', 'image/png', agentA);
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,media_url,created_at) VALUES
      ($1,$2,'customer','image',$3,now() - interval '2 days'),($1,$2,'customer','image',$4,now() - interval '45 days')`,
      [accountA, conversationA, mediaObjectUrl('chat-media', key('sent.png')), `https://app.example${mediaObjectUrl('chat-media', key('old.png'))}`]);
    await owner.query("INSERT INTO message_templates(account_id,user_id,name,body_text,header_media_url) VALUES($1,$2,$3,'Hi',$4)",
      [accountA, adminA, `media_tpl_${seed}`, mediaObjectUrl('chat-media', key('header.png'))]);
    await owner.query("INSERT INTO quick_replies(account_id,user_id,title,kind,interactive_payload) VALUES($1,$2,'Card','interactive',$3::jsonb)",
      [accountA, adminA, JSON.stringify({ header: { type: 'image', path: key('qr.png') } })]);

    const refs = (k: string) => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', k));
    expect(await refs(key('sent.png'))).toEqual(['message']);
    expect(await refs(key('old.png'))).toEqual([]);
    expect(await refs(key('header.png'))).toEqual(['template']);
    expect(await refs(key('qr.png'))).toEqual(['quick_reply']);
    expect(await app(asB, (tx) => findMediaReferences(tx, accountB, 'chat-media', key('sent.png')))).toEqual([]);

    // Referenced media is hidden from the library but keeps its object.
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, recent, viewer(asAgent)))).toEqual({ outcome: 'hidden', references: ['message'], retained: false });
    expect(await row(recent)).toMatchObject({ in_library: false, deleted_at: null });
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, tpl, viewer(asAdmin)))).toMatchObject({ outcome: 'hidden', references: ['template'] });
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, qr, viewer(asAdmin)))).toMatchObject({ outcome: 'hidden', references: ['quick_reply'] });

    // Old, unreferenced media is soft-deleted for the caller to remove.
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, old, viewer(asAgent)))).toEqual({ outcome: 'remove', bucket: 'chat-media', objectKey: key('old.png') });
    expect((await row(old)).deleted_at).not.toBeNull();
    await expect(app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, old, viewer(asAgent)))).rejects.toMatchObject({ status: 404 });
  });

  it('keeps a library image that a storefront product still uses', async () => {
    const image = await media('product-shot.png', 'image/png', adminA);
    const product = (await owner.query("INSERT INTO shop_products(account_id,name) VALUES($1,'Herbal oil') RETURNING id", [accountA])).rows[0].id;
    await owner.query('INSERT INTO shop_product_images(account_id,product_id,media_id,position) VALUES($1,$2,$3,0)', [accountA, product, image]);
    const refs = (k: string) => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', k));
    expect(await refs(key('product-shot.png'))).toEqual(['product']);
    expect(await app(asB, (tx) => findMediaReferences(tx, accountB, 'chat-media', key('product-shot.png')))).toEqual([]);
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, image, viewer(asAdmin)))).toEqual({ outcome: 'hidden', references: ['product'], retained: false });
    expect(await row(image)).toMatchObject({ in_library: false, deleted_at: null });
    await owner.query('DELETE FROM shop_products WHERE id=$1', [product]);
  });

  it('keeps the header media of a scheduled campaign until its dispatch job finishes', async () => {
    const header = await media('campaign-header.png', 'image/png', agentA);
    const url = mediaObjectUrl('chat-media', key('campaign-header.png'));
    const broadcast = (await owner.query(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,scheduled_at)
      VALUES($1,$2,'Launch','launch_tpl','scheduled',now() + interval '1 day') RETURNING id`, [accountA, adminA])).rows[0].id;
    // Shaped like create-campaign: the header URL lives only in the dispatch job payload.
    const job = (await owner.query(`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
      VALUES('broadcast.dispatch',$1,$2::jsonb,$3,now() + interval '1 day') RETURNING id`,
      [accountA, JSON.stringify({ broadcastId: broadcast, scope: 'pending', headerMediaUrl: url }), `broadcast:${broadcast}:initial`])).rows[0].id;
    // Another workspace's job that names the same URL never counts for A, and A's job never counts for B.
    await owner.query(`INSERT INTO jobs(type,tenant_id,payload,status) VALUES('broadcast.dispatch',$1,$2::jsonb,'pending')`,
      [accountB, JSON.stringify({ broadcastId: randomUUID(), headerMediaUrl: mediaObjectUrl('chat-media', key('b-header.png')) })]);

    const refs = (k: string) => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', k));
    expect(await refs(key('campaign-header.png'))).toEqual(['campaign']);
    expect(await refs(key('b-header.png'))).toEqual([]);
    expect(await app(asB, (tx) => findMediaReferences(tx, accountB, 'chat-media', key('campaign-header.png')))).toEqual([]);

    // A running dispatch still holds the media; a finished one does not.
    await owner.query("UPDATE jobs SET status='running' WHERE id=$1", [job]);
    expect(await refs(key('campaign-header.png'))).toEqual(['campaign']);
    await owner.query("UPDATE jobs SET status='done' WHERE id=$1", [job]);
    expect(await refs(key('campaign-header.png'))).toEqual([]);
    await owner.query("UPDATE jobs SET status='pending' WHERE id=$1", [job]);

    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, header, viewer(asAgent)))).toEqual({ outcome: 'hidden', references: ['campaign'], retained: false });
    expect(await row(header)).toMatchObject({ in_library: false, deleted_at: null });
    await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
  });

  it("keeps the media of either version of an A/B campaign while it can still send", async () => {
    const header = await media('ab-header.png', 'image/png', agentA), card = await media('ab-card.png', 'image/png', agentA);
    const urlOf = (name: string) => mediaObjectUrl('chat-media', key(name));
    const broadcast = (await owner.query(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,scheduled_at)
      VALUES($1,$2,'AB','tpl_a','scheduled',now() + interval '1 day') RETURNING id`, [accountA, adminA])).rows[0].id;
    // Shaped like create-campaign: version B's media is only in its broadcast_variants row.
    await owner.query(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_variables,header_media_url)
      VALUES($1,$2,0,'tpl_a','{}',NULL),($1,$2,1,'tpl_b',$3::jsonb,$4)`,
      [accountA, broadcast, JSON.stringify({ extras: { cards: [{ headerMediaUrl: `https://app.example.invalid${urlOf('ab-card.png')}` }] } }), urlOf('ab-header.png')]);
    const refs = (name: string) => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', key(name)));
    for (const status of ['scheduled', 'sending', 'paused']) {
      await owner.query('UPDATE broadcasts SET status=$2 WHERE id=$1', [broadcast, status]);
      expect([await refs('ab-header.png'), await refs('ab-card.png')]).toEqual([['campaign'], ['campaign']]);
    }
    expect(await app(asB, (tx) => findMediaReferences(tx, accountB, 'chat-media', key('ab-header.png')))).toEqual([]);
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, header, viewer(asAgent)))).toEqual({ outcome: 'hidden', references: ['campaign'], retained: false });
    expect(await row(header)).toMatchObject({ in_library: false, deleted_at: null });
    await owner.query("UPDATE broadcasts SET status='sent' WHERE id=$1", [broadcast]);
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, card, viewer(asAgent)))).toMatchObject({ outcome: 'remove' });
    await owner.query('DELETE FROM broadcasts WHERE id=$1', [broadcast]);
  });

  it("keeps the pictures of an ordinary campaign's cards while it can still send", async () => {
    const refs = () => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', key('carousel.png')));
    // Shaped like create-campaign: the cards are only in the campaign's own variables.
    const broadcast = (await owner.query(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,scheduled_at,template_variables)
      VALUES($1,$2,'Cards','tpl','scheduled',now() + interval '1 day',$3) RETURNING id`,
      [accountA, adminA, JSON.stringify({ _send: { cards: [{ headerMediaUrl: `https://app.example.invalid${mediaObjectUrl('chat-media', key('carousel.png'))}` }] } })])).rows[0].id;
    for (const status of ['scheduled', 'sending', 'paused', 'sent']) {
      await owner.query('UPDATE broadcasts SET status=$2 WHERE id=$1', [broadcast, status]);
      expect(await refs(), status).toEqual(status === 'sent' ? [] : ['campaign']);
    }
    await owner.query('DELETE FROM broadcasts WHERE id=$1', [broadcast]);
  });

  it('finds every other record that delivers or sends a stored file', async () => {
    const url = (name: string) => mediaObjectUrl('chat-media', key(name));
    const refs = (name: string) => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', key(name)));
    const ebook = await media('ebook.pdf', 'application/pdf', adminA);
    const insert = async (sql: string, params: unknown[]) => (await owner.query(`${sql} RETURNING id`, params)).rows[0].id as string;
    const broadcast = (name: string, extra = '', value = '') => insert(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,scheduled_at${extra})
      VALUES($1,$2,$3,'tpl','scheduled',now() + interval '1 day'${value})`, [accountA, adminA, name]);
    await owner.query("INSERT INTO shop_products(account_id,name,slug,is_digital,digital_media_id) VALUES($1,'E-book',$2,true,$3)", [accountA, `ebook-${seed}`, ebook]);
    const sequence = await insert("INSERT INTO sequences(account_id,name,channel) VALUES($1,'Welcome','whatsapp')", [accountA]);
    await owner.query(`INSERT INTO sequence_messages(account_id,sequence_id,position,delay_unit,delay_amount,wa_media_type,wa_media_url) VALUES($1,$2,1,'days',1,'image',$3)`, [accountA, sequence, url('step.png')]);
    await owner.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,fallback_policy) VALUES($1,$2,'F','manual',$3)`,
      [accountA, adminA, JSON.stringify({ fallback_message: { text: 'Sorry?', media_type: 'image', media_url: url('sorry.png') } })]);
    await owner.query("INSERT INTO instagram_message_templates(account_id,name,kind,payload,created_by) VALUES($1,'Card','cards',$2,$3)", [accountA, JSON.stringify({ cards: [{ imageUrl: url('ig-card.png') }] }), adminA]);
    const waiting = await broadcast('Waiting');
    await owner.query('UPDATE broadcasts SET awaiting_header_media_url=$2 WHERE id=$1', [waiting, url('waiting.png')]);
    const header = await broadcast('Header');
    await owner.query('UPDATE broadcasts SET header_media_url=$2 WHERE id=$1', [header, url('kept.png')]);
    const person = await broadcast('Per person', ',person_media_kind', ",'image'");
    const contact = (await owner.query('SELECT contact_id FROM conversations WHERE id=$1', [conversationA])).rows[0].contact_id;
    await owner.query("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,header_media_url) VALUES($1,$2,$3,'pending',$4)", [accountA, person, contact, `https://app.example${url('person.png')}`]);
    const draft = await broadcast('Draft');
    await owner.query("INSERT INTO broadcast_drafts(account_id,broadcast_id,state,updated_by) VALUES($1,$2,$3,$4)", [accountA, draft, JSON.stringify({ headerMediaUrl: url('draft.png') }), adminA]);
    const expected = { 'ebook.pdf': ['product'], 'step.png': ['sequence'], 'sorry.png': ['flow'], 'ig-card.png': ['template'], 'waiting.png': ['campaign'], 'kept.png': ['campaign'], 'person.png': ['campaign'], 'draft.png': ['campaign'], 'nowhere.png': [] };
    const found: Record<string, string[]> = {};
    for (const name of Object.keys(expected)) found[name] = await refs(name);
    expect(found).toEqual(expected);
    expect(await app(asB, (tx) => findMediaReferences(tx, accountB, 'chat-media', key('ebook.pdf')))).toEqual([]);
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, ebook, viewer(asAdmin)))).toEqual({ outcome: 'hidden', references: ['product'], retained: false });
    await owner.query('DELETE FROM broadcasts WHERE account_id=$1', [accountA]);
  });

  it('keeps a file an AI agent may send until it leaves the agent, also against a direct delete', async () => {
    const file = await media('brochure.pdf', 'application/pdf', adminA);
    const agentOf = async (account: string) => (await owner.query(
      "INSERT INTO ai_agents(account_id,name,role) VALUES($1,'Shop','general') RETURNING id", [account])).rows[0].id;
    const refs = () => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', key('brochure.pdf')));
    const agent = await agentOf(accountA);
    // Another workspace's agent with a file of the same name does not count, and it cannot point at this one.
    const foreign = await agentOf(accountB);
    await expect(owner.query('INSERT INTO ai_agent_files(account_id,agent_id,media_id) VALUES($1,$2,$3)', [accountB, foreign, file])).rejects.toThrow(/media_fkey/);
    expect(await refs()).toEqual([]);
    await owner.query('INSERT INTO ai_agent_files(account_id,agent_id,media_id) VALUES($1,$2,$3)', [accountA, agent, file]);
    expect(await refs()).toEqual(['ai_agent']);
    expect(await app(asB, (tx) => findMediaReferences(tx, accountB, 'chat-media', key('brochure.pdf')))).toEqual([]);
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, file, viewer(asAdmin)))).toEqual({ outcome: 'hidden', references: ['ai_agent'], retained: false });
    expect(await row(file)).toMatchObject({ in_library: false, deleted_at: null });
    const loose = `account-${accountA}/${seed}-loose.pdf`;
    const looseId = (await owner.query(`INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size) VALUES($1,$2,'chat-media',$3,'application/pdf',1) RETURNING id`, [accountA, adminA, loose])).rows[0].id;
    await owner.query('INSERT INTO ai_agent_files(account_id,agent_id,media_id) VALUES($1,$2,$3)', [accountA, agent, looseId]);
    await expect(app(asAdmin, (tx) => assertDirectObjectChange(tx, accountA, 'chat-media', loose, viewer(asAdmin)))).rejects.toMatchObject({ code: 'in_use', status: 409 });
    await owner.query('DELETE FROM ai_agent_files WHERE agent_id=$1', [agent]);
    await app(asAdmin, (tx) => assertDirectObjectChange(tx, accountA, 'chat-media', loose, viewer(asAdmin)));
    await owner.query('UPDATE media_objects SET in_library=true WHERE id=$1', [file]);
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, file, viewer(asAdmin)))).toMatchObject({ outcome: 'remove' });
  });

  it('keeps the picture of the link page until another one is chosen (backlog 307)', async () => {
    const image = await media('link-page.png', 'image/png', adminA);
    const refs = () => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', key('link-page.png')));
    // Another workspace's page that names the id does not hold it.
    await owner.query('INSERT INTO shop_link_page(account_id,image) VALUES($1,$2)', [accountB, `media:${image}`]);
    expect(await refs()).toEqual([]);
    await owner.query('INSERT INTO shop_link_page(account_id,image) VALUES($1,$2)', [accountA, `media:${image}`]);
    expect(await refs()).toEqual(['product']);
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, image, viewer(asAdmin)))).toEqual({ outcome: 'hidden', references: ['product'], retained: false });
    await owner.query('UPDATE shop_link_page SET image=NULL WHERE account_id=$1', [accountA]);
    expect(await refs()).toEqual([]);
    await owner.query('DELETE FROM shop_link_page WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
  });

  it('keeps a file of the link page gallery, whatever its switch says, until it is taken out (backlog 302)', async () => {
    const video = await media('gallery.mp4', 'video/mp4', adminA);
    const refs = () => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', key('gallery.mp4')));
    const gallery = JSON.stringify([{ id: '0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f', alt: null }, { id: video, alt: 'Brewing' }]);
    await owner.query('INSERT INTO shop_link_page(account_id,gallery) VALUES($1,$2::jsonb)', [accountB, gallery]);
    expect(await refs()).toEqual([]);
    await owner.query('INSERT INTO shop_link_page(account_id,gallery) VALUES($1,$2::jsonb)', [accountA, gallery]);
    expect(await refs()).toEqual(['product']);
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, video, viewer(asAdmin)))).toEqual({ outcome: 'hidden', references: ['product'], retained: false });
    await owner.query("UPDATE shop_link_page SET gallery='[]', background_video=$2 WHERE account_id=$1", [accountA, `media:${video}`]);
    expect(await refs(), 'the video behind the page (backlog 297)').toEqual(['product']);
    await owner.query('UPDATE shop_link_page SET background_video=NULL WHERE account_id=$1', [accountA]);
    expect(await refs()).toEqual([]);
    await owner.query('DELETE FROM shop_link_page WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
  });

  it('keeps a picture a website chat widget uses until the widget is deleted', async () => {
    const image = await media('widget-launcher.png', 'image/png', adminA);
    const widget = async (account: string, appearance: object) => (await owner.query(
      'INSERT INTO web_widgets(account_id,name,public_key,appearance) VALUES($1,$2,$3,$4) RETURNING id',
      [account, `W ${randomUUID().slice(0, 8)}`, `wk_${randomUUID().replaceAll('-', '').slice(0, 24)}`, appearance])).rows[0].id;
    const id = await widget(accountA, { launcher_image: image });
    const refs = () => app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', key('widget-launcher.png')));
    expect(await refs()).toEqual(['webchat']);
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, image, viewer(asAdmin)))).toEqual({ outcome: 'hidden', references: ['webchat'], retained: false });
    expect(await row(image)).toMatchObject({ in_library: false, deleted_at: null });
    await owner.query('UPDATE web_widgets SET deleted_at=now(), enabled=false WHERE id=$1', [id]);
    // Another workspace's widget that names the id does not hold it.
    await widget(accountB, { avatar: image });
    expect(await refs()).toEqual([]);
    await owner.query('UPDATE media_objects SET in_library=true WHERE id=$1', [image]);
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, image, viewer(asAdmin)))).toMatchObject({ outcome: 'remove' });
  });

  /** What uses the file, for this workspace and for the other one. */
  const uses = async (name: string) => [await app(asAgent, (tx) => findMediaReferences(tx, accountA, 'chat-media', key(name))),
    await app(asB, (tx) => findMediaReferences(tx, accountB, 'chat-media', key(name)))];

  it('keeps the file of a sequence step until the sequence is deleted', async () => {
    const file = await media('step.pdf', 'application/pdf', agentA);
    const sequence = (await owner.query("INSERT INTO sequences(account_id,channel,name,status) VALUES($1,'whatsapp','Welcome','active') RETURNING id", [accountA])).rows[0].id;
    const step = (await owner.query(`INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit,wa_media_type,wa_media_url)
      VALUES($1,$2,0,1,'days','document',$3) RETURNING id`, [accountA, sequence, `https://app.example.invalid${mediaObjectUrl('chat-media', key('step.pdf'))}`])).rows[0].id;
    expect(await uses('step.pdf')).toEqual([['sequence'], []]);
    // Both can be turned on again.
    await owner.query("UPDATE sequences SET status='paused' WHERE id=$1", [sequence]);
    await owner.query('UPDATE sequence_messages SET active=false WHERE id=$1', [step]);
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, file, viewer(asAgent)))).toEqual({ outcome: 'hidden', references: ['sequence'], retained: false });
    expect(await row(file)).toMatchObject({ in_library: false, deleted_at: null });
    await owner.query("UPDATE sequences SET status='archived' WHERE id=$1", [sequence]);
    expect(await uses('step.pdf')).toEqual([[], []]);
  });

  it('keeps the header media of a campaign that waits for its template until it is cancelled', async () => {
    const file = await media('waiting.png', 'image/png', agentA);
    const broadcast = (await owner.query(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,paused_at,pause_reason,awaiting_header_media_url)
      VALUES($1,$2,'Waiting','waiting_tpl','paused',now(),'awaiting_template',$3) RETURNING id`, [accountA, adminA, mediaObjectUrl('chat-media', key('waiting.png'))])).rows[0].id;
    expect(await uses('waiting.png')).toEqual([['campaign'], []]);
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, file, viewer(asAgent)))).toEqual({ outcome: 'hidden', references: ['campaign'], retained: false });
    expect(await row(file)).toMatchObject({ in_library: false, deleted_at: null });
    await owner.query("UPDATE broadcasts SET status='cancelled', paused_at=NULL, pause_reason=NULL WHERE id=$1", [broadcast]);
    expect(await uses('waiting.png')).toEqual([[], []]);
  });

  it('keeps the card pictures of a campaign until it is sent', async () => {
    const file = await media('card.png', 'image/png', agentA);
    const cards = { cards: [{ headerMediaUrl: `https://app.example.com${mediaObjectUrl('chat-media', key('card.png'))}` }] };
    const broadcast = (await owner.query(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,template_variables)
      VALUES($1,$2,'Cards','cards_tpl','sending',$3) RETURNING id`, [accountA, adminA, JSON.stringify(cards)])).rows[0].id;
    expect(await uses('card.png')).toEqual([['campaign'], []]);
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, file, viewer(asAgent)))).toEqual({ outcome: 'hidden', references: ['campaign'], retained: false });
    await owner.query("UPDATE broadcasts SET status='sent' WHERE id=$1", [broadcast]);
    expect(await uses('card.png')).toEqual([[], []]);
  });

  it('keeps the file a digital product delivers, also when the product is archived', async () => {
    const file = await media('download.pdf', 'application/pdf', agentA);
    const product = (await owner.query("INSERT INTO shop_products(account_id,name,is_digital,digital_media_id) VALUES($1,'E-book',true,$2) RETURNING id", [accountA, file])).rows[0].id;
    expect(await uses('download.pdf')).toEqual([['product'], []]);
    await owner.query("UPDATE shop_products SET status='archived' WHERE id=$1", [product]);
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, file, viewer(asAgent)))).toEqual({ outcome: 'hidden', references: ['product'], retained: false });
    expect(await row(file)).toMatchObject({ in_library: false, deleted_at: null });
    await owner.query('DELETE FROM shop_products WHERE id=$1', [product]);
    expect(await uses('download.pdf')).toEqual([[], []]);
  });

  it('keeps media under a retention date and enforces who may delete', async () => {
    const retained = await media('retained.png', 'image/png', agentA);
    await owner.query("UPDATE media_objects SET retain_until=now() + interval '1 day' WHERE id=$1", [retained]);
    expect(await app(asAgent, (tx) => prepareLibraryDelete(tx, accountA, retained, viewer(asAgent)))).toEqual({ outcome: 'hidden', references: [], retained: true });

    const theirs = await media('theirs.png', 'image/png', agentA);
    await expect(app(asAgent2, (tx) => prepareLibraryDelete(tx, accountA, theirs, viewer(asAgent2)))).rejects.toMatchObject({ status: 403 });
    // A viewer's row lock is filtered by the agent+ write policy, so the row is invisible to them.
    await expect(app(asViewer, (tx) => prepareLibraryDelete(tx, accountA, theirs, viewer(asViewer)))).rejects.toMatchObject({ status: 404 });
    await expect(app(asB, (tx) => prepareLibraryDelete(tx, accountA, theirs, viewer(asB)))).rejects.toMatchObject({ status: 404 });
    await expect(app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, 'not-a-uuid', viewer(asAdmin)))).rejects.toMatchObject({ status: 404 });
    expect(await row(theirs)).toMatchObject({ in_library: true, deleted_at: null });
    expect(await app(asAdmin, (tx) => prepareLibraryDelete(tx, accountA, theirs, viewer(asAdmin)))).toMatchObject({ outcome: 'remove' });
  });
});
