import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** Who is signed in; the role order is the real one. */
const h = vi.hoisted(() => ({ ctx: { accountId: '', userId: '', role: 'agent' } }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async (role: string) => {
    const order = ['viewer', 'agent', 'admin', 'owner'];
    if (order.indexOf(h.ctx.role) < order.indexOf(role)) {
      const { ForbiddenError } = await import('@/lib/auth/account');
      throw new ForbiddenError();
    }
    return h.ctx;
  },
}));

import { GET, POST } from '@/app/api/payments/links/route';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { rateLimitStorageKey } from '@/lib/rate-limit';
import { encrypt } from '@/lib/whatsapp/encryption';
import { createPaymentLinkRecord, reconcilePaymentLink, sendPaymentLinkMessage } from './links';
import { savePaymentProvider } from './providers';

// Backlog 332 on PostgreSQL: a payment link with item lines, from the API to the row, the provider and the chat. The network
// (Razorpay and Meta) and the session are the only fakes.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const ENV = {
  PAYMENT_REQUEST_ITEMS_ENABLED: 'true', SEND_GUARD_ENABLED: '', APP_URL: 'https://app.example.test',
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
};
const A = randomUUID(), B = randomUUID(), agent = randomUUID(), viewer = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
const asAgent: TenantContext = { accountId: A, userId: agent, role: 'agent' };
let db: pg.Client;
let chat = '', igChat = '';
let n = 0;
/** What Razorpay was asked to create, its answer (null: a normal one), and what reached Meta. */
let asked: Record<string, unknown>[] = [];
let razorpay: (() => Response) | null = null;
let whatsapp: string[] = [];
let instagram: Record<string, unknown>[] = [];

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'api.razorpay.com') {
    if (init?.method !== 'POST') return Response.json({ payment_links: [] });
    const body = JSON.parse(String(init.body));
    asked.push(body);
    if (razorpay) return razorpay();
    const id = `plink_L${seed}${++n}`;
    return Response.json({ id, short_url: `https://rzp.io/l/${id}`, status: 'created', amount: body.amount, amount_paid: 0, currency: body.currency, reference_id: body.reference_id, expire_by: body.expire_by ?? 0, payments: null });
  }
  if (url.hostname === 'graph.facebook.com') {
    whatsapp.push(JSON.parse(String(init?.body)).text.body);
    return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
  }
  if (url.hostname === 'graph.instagram.com') {
    const body = JSON.parse(String(init?.body));
    instagram.push(body.message);
    return Response.json({ recipient_id: body.recipient.id, message_id: `mid.${randomUUID()}` });
  }
  throw new Error(`unexpected request to ${url.hostname}`);
}

const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
const id = async (sql: string, values: unknown[]) => (await q(sql, values))[0].id as string;
const items = [{ name: 'Rose soap', quantity: 2, unit_amount_minor: 25_000 }, { name: 'Candle *new*', quantity: 1, unit_amount_minor: 10_050 }];
const post = async (body: Record<string, unknown>) => {
  const res = await POST(new Request('http://localhost/api/payments/links', { method: 'POST', body: JSON.stringify({ currency: 'INR', client_request_id: randomUUID(), ...body }) }));
  return { status: res.status, body: await res.json() };
};
const list = async () => (await GET(new Request('http://localhost/api/payments/links'))).json();
const rows = () => q('SELECT * FROM payment_links WHERE account_id=$1 ORDER BY created_at', [A]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('payment links with item lines (backlog 332) on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const [role] = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role.role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Items test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[agent, viewer, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Items A',$2),($3,'Items B',$4)", [A, agent, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent'),($1,$3,'viewer'),($4,$5,'owner')", [A, agent, viewer, B, ownerB]);
    const number = await id("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status) VALUES($1,$2,$3,$4,$5,'connected') RETURNING id::text AS id",
      [A, agent, `65${seed}`, `66${seed}`, encrypt('test-only-token')]);
    const contact = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id::text AS id", [A, agent, `+9198${seed}`]);
    chat = await id("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id", [A, agent, contact, number]);
    const ig = await id('INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING id::text AS id',
      [A, `179${seed}`, 'shop', encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], agent]);
    const igContact = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Ravi','') RETURNING id::text AS id", [A, agent]);
    igChat = await id("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id::text AS id", [A, agent, igContact, ig]);
    await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)", [A, igContact, ig, `56${seed}`]);
    for (const conversation of [chat, igChat]) await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hi')", [A, conversation]);
    for (const [account, user, key] of [[A, agent, 'rzp_test_ItemsKey0001'], [B, ownerB, 'rzp_test_ItemsKey0002']])
      await withTenant({ accountId: account, userId: user, role: 'owner' }, (tx) => savePaymentProvider(tx, account, { keyId: key, keySecret: 'test-only', webhookSecret: 'test-only-hook' }));
  });
  beforeEach(() => {
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
    vi.stubGlobal('fetch', fakeFetch);
    h.ctx = { accountId: A, userId: agent, role: 'agent' };
    asked = []; whatsapp = []; instagram = []; razorpay = null;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await q('DELETE FROM payment_links WHERE account_id=$1', [A]);
    // The tests together make more links in a minute than one member may.
    await q('DELETE FROM auth_rate_limits WHERE key=$1', [rateLimitStorageKey(`paymentLink:${agent}`, 60_000)]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[agent, viewer, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('saves the lines with the link, shows them to agents only, and sends them once with the total', async () => {
    const at = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3 * 60 * 60_000).toISOString();
    const body = { items, description: 'Order 7', conversation_id: chat, send: true, expires_at: at, client_request_id: randomUUID() };
    const made = await post(body);
    expect(made).toMatchObject({ status: 201, body: { outcome: 'created', send: { status: 'sent' }, link: { items, amount_minor: 60_050, expires_at: at } } });
    const url = made.body.link.short_url as string;
    expect(whatsapp).toEqual([`• \u2068Rose soap\u2069: 2 × ₹250.00 = ₹500.00\n• \u2068Candle ∗new∗\u2069: ₹100.50\nTotal: ₹600.50\n${url}`]);
    expect(await q("SELECT content_text FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [chat])).toEqual([{ content_text: whatsapp[0] }]);
    // Razorpay: the sum, the lines in the description, the exact end, and nothing about the customer.
    expect(asked).toEqual([expect.objectContaining({ amount: 60_050, description: 'Order 7: 2 × Rose soap, 1 × Candle *new*', expire_by: new Date(at).getTime() / 1000 })]);
    expect(asked[0]).not.toHaveProperty('customer');
    expect(await list()).toMatchObject({ request_items: true, links: [{ items, amount_minor: 60_050 }] });

    // The same click again: the same link, nothing made or sent twice.
    expect(await post(body)).toMatchObject({ status: 200, body: { outcome: 'existing', link: { id: made.body.link.id, items } } });
    expect([asked.length, whatsapp.length, (await rows()).length]).toEqual([1, 1, 1]);

    // Another workspace sees nothing, in the API and in the database.
    h.ctx = { accountId: B, userId: ownerB, role: 'owner' };
    expect((await list()).links).toEqual([]);
    expect(await withTenant({ accountId: B, userId: ownerB, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`SELECT items FROM payment_links WHERE account_id=${A}::uuid`)).toEqual([]);
    h.ctx = { accountId: A, userId: viewer, role: 'viewer' };
    expect((await POST(new Request('http://localhost', { method: 'POST', body: JSON.stringify(body) }))).status).toBe(403);
    expect((await rows()).length).toBe(1);
  });

  it('refuses the same request id with other lines, also when the total is the same', async () => {
    const client_request_id = randomUUID();
    expect((await post({ items, client_request_id })).status).toBe(201);
    for (const other of [
      { items: [items[1], items[0]] },
      { items: [{ ...items[0], name: 'Lily soap' }, items[1]] },
      { items: [{ name: 'All', quantity: 1, unit_amount_minor: 60_050 }] },
      { amount: '600.50' },
    ]) expect(await post({ ...other, client_request_id })).toMatchObject({ status: 409, body: { code: 'reference_conflict' } });
    const plain = randomUUID();
    expect((await post({ amount: '600.50', client_request_id: plain })).status).toBe(201);
    expect(await post({ items, client_request_id: plain })).toMatchObject({ status: 409, body: { code: 'reference_conflict' } });
    expect((await rows()).length).toBe(2);
  });

  it('stores nothing for a wrong total, wrong lines, a wrong date, or while the switch is off', async () => {
    expect(await post({ items, amount: '1.00' })).toMatchObject({ status: 400, body: { code: 'items_total' } });
    expect(await post({ items: [{ name: 'x', quantity: 1 }] })).toMatchObject({ status: 400, body: { code: 'invalid_items' } });
    expect(await post({ items, expires_at: new Date(Date.now() + 60_000).toISOString() })).toMatchObject({ status: 400, body: { code: 'invalid_expiry' } });
    vi.stubEnv('PAYMENT_REQUEST_ITEMS_ENABLED', '');
    expect(await post({ items })).toMatchObject({ status: 400, body: { code: 'items_off' } });
    expect(await rows()).toEqual([]);
    expect(asked).toEqual([]);
    // A link without lines is as before: no lines, no text but the link.
    const made = await post({ amount: '5.00', conversation_id: chat, send: true });
    expect(made).toMatchObject({ status: 201, body: { link: { items: null } } });
    expect(whatsapp).toEqual([made.body.link.short_url]);
    expect(asked[0]).not.toHaveProperty('description');
    expect(await list()).not.toHaveProperty('request_items');
  });

  it('creates the same again after an unknown outcome, and sends stored lines, with the switch turned off meanwhile', async () => {
    razorpay = () => Response.json({}, { status: 503 });
    const made = await post({ items, conversation_id: chat });
    expect(made.body).toMatchObject({ outcome: 'unknown', link: { status: 'unknown', items } });
    razorpay = null;
    vi.stubEnv('PAYMENT_REQUEST_ITEMS_ENABLED', '');
    const { link } = await reconcilePaymentLink(A, made.body.link.id);
    expect(link).toMatchObject({ status: 'created', items });
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
    await sendPaymentLinkMessage({ ...asAgent, userId: agent, role: 'agent', linkId: link.id, intentKey: `items:${link.id}` });
    expect(whatsapp[0]).toContain('• \u2068Rose soap\u2069: 2 × ₹250.00 = ₹500.00');
  });

  it('sends and stores the longest WhatsApp message whole', async () => {
    const longest = Array.from({ length: 20 }, (_, i) => ({ name: String(i + 1).padEnd(80, 'x'), quantity: 9999, unit_amount_minor: 4_000_000_000 }));
    const made = await post({ items: longest, conversation_id: chat, send: true, message: 'm'.repeat(900) });
    expect(made).toMatchObject({ status: 201, body: { send: { status: 'sent' } } });
    expect(whatsapp[0].length).toBeLessThanOrEqual(4096);
    expect(whatsapp[0].match(/^• /gm)).toHaveLength(20);
    expect(await q('SELECT content_text FROM messages WHERE id=$1', [made.body.send.message_id])).toEqual([{ content_text: whatsapp[0] }]);
  });

  it('sends the Pay now card on Instagram, shortened to its limit with the total kept', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `Item ${i + 1} ${'x'.repeat(60)}`, quantity: 1, unit_amount_minor: 10_000 }));
    for (const lines of [items, many]) expect(await post({ items: lines, conversation_id: igChat, send: true })).toMatchObject({ status: 201, body: { send: { status: 'sent' } } });
    const cards = instagram.map((m) => (m as { attachment: { payload: { text: string; buttons: { url: string }[] } } }).attachment.payload);
    expect(cards[0].text).toBe('• \u2068Rose soap\u2069: 2 × ₹250.00 = ₹500.00\n• \u2068Candle ∗new∗\u2069: ₹100.50\nTotal: ₹600.50');
    expect(cards[1].text.length).toBeLessThanOrEqual(640);
    expect(cards[1].text).toMatch(/\n\+ 1\d more\nTotal: ₹2,000\.00$/);
    for (const card of cards) expect(card.buttons[0].url).toMatch(/^https:\/\/rzp\.io\//);
    // A message too long for the card: plain text, with the total and the whole link.
    const long = await post({ items: many, conversation_id: igChat, send: true, message: 'm'.repeat(700) });
    expect((instagram[2] as { text: string }).text).toMatch(new RegExp(`Total: ₹2,000\\.00\\n${long.body.link.short_url}$`));
  });

  it('sends the card with the message alone on Instagram when not even the total fits next to it', async () => {
    const send = (message: string) => post({ items, conversation_id: igChat, send: true, message });
    // 640 characters is the card, 1000 bytes the text: this Hindi message is 639 characters and 1917 bytes.
    const hindi = '\u0928'.repeat(639);
    expect(await send(hindi)).toMatchObject({ status: 201, body: { send: { status: 'sent' } } });
    expect((instagram[0] as { attachment: { payload: { text: string } } }).attachment.payload.text).toBe(hindi);
    // Too long for the card, and as a text only without the total.
    const long = '\u00e9'.repeat(48) + 'm'.repeat(852);
    const text = await send(long);
    expect(text).toMatchObject({ status: 201, body: { send: { status: 'sent' } } });
    expect((instagram[1] as { text: string }).text).toBe(`${long}\n${text.body.link.short_url}`);
    // The card has no room for the total, the text has: the text goes out.
    await send('m'.repeat(630));
    expect((instagram[2] as { text: string }).text).toMatch(/^m{630}\n[^]*Total: ₹600\.50\nhttps:/);
  });

  it('refuses the same request id with another chosen expiry, but never for minutes from now', async () => {
    const at = (ms: number) => new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3 * 60 * 60_000 + ms).toISOString();
    const chosen = { amount: '5.00', client_request_id: randomUUID(), expires_at: at(987) };
    const made = await post(chosen);
    expect(made.status).toBe(201);
    // Razorpay's whole seconds are stored: the same time again is still the same.
    expect(await post(chosen)).toMatchObject({ status: 200, body: { link: { id: made.body.link.id } } });
    expect(await post({ ...chosen, expires_at: at(60_987) })).toMatchObject({ status: 409, body: { code: 'reference_conflict' } });
    expect(await post({ ...chosen, expires_at: undefined, expire_minutes: 60 })).toMatchObject({ status: 200, body: { link: { id: made.body.link.id } } });
    // A link made without a date is another one too.
    const plain = { amount: '5.00', client_request_id: randomUUID() };
    expect((await post(plain)).status).toBe(201);
    expect(await post({ ...plain, expires_at: at(0) })).toMatchObject({ status: 409, body: { code: 'reference_conflict' } });
    // The other callers work their time out again on each replay.
    const bot = (minutes: number) => createPaymentLinkRecord({ accountId: A, actor: { kind: 'bot' }, amountMinor: 500, currency: 'INR',
      referenceId: `fl_${plain.client_request_id.replace(/-/g, '')}`, expireBy: new Date(Date.now() + minutes * 60_000) });
    expect((await bot(60)).outcome).toBe('created');
    expect((await bot(120)).outcome).toBe('existing');
    expect((await rows()).length).toBe(3);
  });

  it('the database takes only a list of 1 to 20 lines, and the app role cannot change them', async () => {
    const { body } = await post({ items });
    for (const bad of ['{}', '[]', '"x"', 'null', JSON.stringify(Array(21).fill(items[0]))])
      await expect(q('UPDATE payment_links SET items=$2::jsonb WHERE id=$1', [body.link.id, bad]), bad).rejects.toThrow(/payment_links_items_check/);
    await expect(withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE payment_links SET items=NULL WHERE id=${body.link.id}::uuid`)).rejects.toThrow();
    expect(await withTenant({ accountId: B, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE payment_links SET items=NULL WHERE id=${body.link.id}::uuid`, getWorkerPrisma())).toBe(0);
    expect(await q("SELECT convalidated FROM pg_constraint WHERE conname='payment_links_items_check'")).toEqual([{ convalidated: true }]);
  });
});
