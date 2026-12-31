// A07 (175) on PostgreSQL, through the real routes: a contact's saved addresses are the shop's own rows, only agents of the area Shop change
// them, a masked member only reads, no other contact's or workspace's address can be reached; and "Deliver to" on a manual order copies the
// address at the same price, for the parcel and the tax papers, also after an edit and after the contact is erased.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const h = vi.hoisted(() => ({ limits: [] as string[], full: false }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async (key: string) => { h.limits.push(key); return { success: !h.full, limit: 1, remaining: 1, reset: Date.now() + 1000 }; } }));

import { GET as optionsRoute } from '@/app/api/commerce/orders/manual-options/route';
import { POST as counterRoute } from '@/app/api/commerce/orders/counter/route';
import { POST as orderRoute } from '@/app/api/commerce/orders/route';
import { DELETE, PUT } from '@/app/api/contacts/[id]/addresses/[addressId]/route';
import { GET, POST } from '@/app/api/contacts/[id]/addresses/route';
import { setRouteHeader } from '@/lib/auth/route-header';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { mergeContacts } from '@/lib/contacts/merge';
import { contactOverview } from '@/lib/contacts/profile';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { recordOfflinePayment } from '@/lib/payments/offline';
import { shippableAddress } from '@/lib/fulfilment/shipments';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type SignedRequestOptions, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { issueReceiptTx, issueTaxInvoiceTx } from './documents';
import { editOrder } from './order-edits';
import { loadOrderTrackingTx } from './order-tracking';
import { listAddressesTx, saveAddressTx } from './shop-customer';

const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const HOME = { name: 'Asha Rao', phone: '+919812345678', line1: '12 MG Road', line2: null, city: 'Bengaluru', state: 'Karnataka', state_code: '29', postal_code: '560001', country: 'IN',
  instructions: 'Call +919812345678 at the gate' };

describe.skipIf(!fixtureDatabaseUrls())('[TEN-01][SEC-03] saved addresses of a contact (A07, 175)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  let owner: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let variant = '';
  let n = 0;
  const logs: unknown[] = [];

  async function contact(t = a): Promise<string> {
    return (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id::text',
      [t.accountId, t.users.owner.userId, `+9176${String(Date.now()).slice(-4)}${1000 + ++n}`, 'Asha']))[0].id;
  }
  const seed = async (contactId: string, city = 'Bengaluru', t = a): Promise<string> =>
    (await q(`INSERT INTO shop_customer_addresses(account_id,contact_id,name,phone,line1,city,state,state_code,postal_code,country)
      VALUES($1,$2,'Asha Rao','+919812345678','12 MG Road',$3,'Karnataka','29','560001','IN') RETURNING id::text`, [t.accountId, contactId, city]))[0].id;
  async function call(user: FixtureUser, handler: unknown, method: string, url: string, params: Record<string, string>, body?: unknown, options?: SignedRequestOptions) {
    const request = await signedRequest(user, method, url, body, options);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute(handler as never, request, params);
    return { status: response.status, body: await response.json() };
  }
  const list = (id: string, user = agent) => call(user, GET, 'GET', `/api/contacts/${id}/addresses`, { id });
  const add = (id: string, body: unknown = HOME, user = agent, options?: SignedRequestOptions) => call(user, POST, 'POST', `/api/contacts/${id}/addresses`, { id }, body, options);
  const change = (id: string, addressId: string, body: unknown = HOME, user = agent, options?: SignedRequestOptions) =>
    call(user, PUT, 'PUT', `/api/contacts/${id}/addresses/${addressId}`, { id, addressId }, body, options);
  const remove = (id: string, addressId: string, user = agent, options?: SignedRequestOptions) =>
    call(user, DELETE, 'DELETE', `/api/contacts/${id}/addresses/${addressId}`, { id, addressId }, undefined, options);
  const order = (contactId: string, extra: Record<string, unknown> = {}, user = agent) => call(user, orderRoute, 'POST', '/api/commerce/orders', {},
    { contact_id: contactId, client_request_id: randomUUID(), lines: [{ variant_id: variant, qty: 2 }], ...extra });
  const stored = (id: string) => q('SELECT id::text, city FROM shop_customer_addresses WHERE contact_id=$1 ORDER BY created_at, id', [id]);
  const audits = (id: string) => q("SELECT user_id::text, action, metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'contacts.address%' AND resource_id=$2 ORDER BY created_at, id", [a.accountId, id]);
  const mask = async (on: boolean) => {
    await q('UPDATE account_memberships SET mask_phone_numbers=$3 WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId, on]);
    clearSessionCacheForTests();
  };
  /** As the shop does it for a signed-in buyer. */
  const shop = <T,>(work: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: a.accountId, role: 'owner' }, work, getWorkerPrisma());
  const buyer = (contactId: string) => ({ accountId: a.accountId, contactId, sessionId: '', phoneMasked: '', tokenHash: '' });

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'addresses' }));
    ({ owner, agent, viewer } = a.users);
    await q(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,legal_name,gstin,address,state_code,document_prefix)
      VALUES($1,'INR',true,1800,'Veda Herbs','29AAPFU0939F1ZR','Bengaluru','29','VH')
      ON CONFLICT(account_id) DO UPDATE SET currency='INR',prices_include_tax=true,default_tax_rate_bps=1800,legal_name='Veda Herbs',gstin='29AAPFU0939F1ZR',state_code='29'`, [a.accountId]);
    // A delivery charge exists for the shop: a manual order must never get it.
    await q("INSERT INTO shipping_rates(account_id,name,country,fee_minor) VALUES($1,'India','IN',5000)", [a.accountId]);
    const product = (await q("INSERT INTO shop_products(account_id,name,status,content_reviewed_at) VALUES($1,'Face oil','published',now()) RETURNING id", [a.accountId]))[0].id;
    variant = (await q("INSERT INTO shop_variants(account_id,product_id,sku,price_minor) VALUES($1,$2,$3,129900) RETURNING id::text", [a.accountId, product, `OIL-${randomUUID().slice(0, 8)}`]))[0].id;
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,500)', [a.accountId, variant]);
  }, 120_000);
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(() => {
    vi.stubEnv('CONTACT_ADDRESSES_ENABLED', 'true');
    h.full = false;
    h.limits.length = 0;
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(...args); });
  });
  afterEach(async () => {
    // No address text in a log or an audit row.
    expect(JSON.stringify([logs, await q("SELECT * FROM audit_logs WHERE account_id=$1 AND (action LIKE 'contacts.address%' OR action LIKE 'order.%')", [a.accountId])]))
      .not.toMatch(/MG Road|9812345678|Asha|560001/);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('an agent adds, changes and deletes; the shop shows the same rows; every change is audited with ids only', async () => {
    const id = await contact();
    expect((await list(id)).body).toEqual({ addresses: [], can_change: true });
    const added = await add(id, { ...HOME, phone: '+91 98123-45678', contact_id: randomUUID(), id: randomUUID() });
    expect(added).toMatchObject({ status: 201, body: { can_change: true, addresses: [HOME] } });
    const addressId = added.body.addresses[0].id;
    expect(await shop((tx) => listAddressesTx(tx, buyer(id)))).toEqual(added.body.addresses);
    expect(await change(id, addressId, { ...HOME, city: 'Mysuru' })).toMatchObject({ status: 200, body: { addresses: [{ id: addressId, city: 'Mysuru' }] } });
    // What the buyer saves in the shop is there for the team.
    await shop((tx) => saveAddressTx(tx, buyer(id), { address: { ...HOME, city: 'Pune' } }));
    expect((await list(id)).body.addresses.map((x: { city: string }) => x.city)).toEqual(['Mysuru', 'Pune']);
    expect(await remove(id, addressId)).toMatchObject({ status: 200, body: { addresses: [{ city: 'Pune' }] } });
    expect(await remove(id, addressId)).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(await audits(id)).toEqual(['added', 'changed', 'deleted'].map((done) =>
      ({ user_id: agent.userId, action: `contacts.address_${done}`, metadata: { address_id: addressId } })));
  });

  it('refuses wrong fields with their name, a body that is too large, a failed CSRF or Origin check, and too many requests', async () => {
    const id = await contact(), saved = await seed(id);
    expect(await add(id, { ...HOME, postal_code: '!' })).toMatchObject({ status: 400, body: { code: 'invalid', field: 'postal_code' } });
    expect(await add(id, { ...HOME, phone: 'none' })).toMatchObject({ status: 400, body: { code: 'invalid', field: 'phone' } });
    expect((await add(id, ['x'])).status).toBe(400);
    expect(await add(id, { ...HOME, instructions: 'x'.repeat(9000) })).toMatchObject({ status: 413, body: { code: 'too_large' } });
    for (const options of [{ omitCsrf: true }, { origin: 'https://evil.example' }]) {
      expect((await add(id, HOME, agent, options)).status).toBe(403);
      expect((await change(id, saved, HOME, agent, options)).status).toBe(403);
      expect((await remove(id, saved, agent, options)).status).toBe(403);
    }
    h.limits.length = 0;
    h.full = true;
    expect([(await list(id)).status, (await add(id)).status, (await change(id, saved)).status, (await remove(id, saved)).status]).toEqual([429, 429, 429, 429]);
    expect([...new Set(h.limits)]).toEqual([`contacts:addresses:read:${agent.userId}`, `contacts:addresses:write:${agent.userId}`]);
    expect(await stored(id)).toEqual([{ id: saved, city: 'Bengaluru' }]);
    expect(await audits(id)).toEqual([]);
  });

  it('another contact\'s address and another workspace read as not found, and stay as they are', async () => {
    const id = await contact(), other = await contact(), foreign = await contact(b);
    const others = await seed(other, 'Pune'), foreigns = await seed(foreign, 'Delhi', b);
    for (const addressId of [others, foreigns, randomUUID(), 'not-an-id']) {
      expect(await change(id, addressId)).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect(await remove(id, addressId)).toMatchObject({ status: 404, body: { code: 'not_found' } });
    }
    for (const contactId of [foreign, randomUUID(), 'not-an-id']) {
      expect(await list(contactId)).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect((await add(contactId)).status).toBe(404);
      expect((await change(contactId, foreigns)).status).toBe(404);
      expect((await remove(contactId, foreigns)).status).toBe(404);
    }
    expect([await stored(id), await stored(other), await stored(foreign)]).toEqual([[], [{ id: others, city: 'Pune' }], [{ id: foreigns, city: 'Delhi' }]]);
  });

  it('takes five and no sixth; with the shop at the same moment one of the two gets the last place', async () => {
    const id = await contact();
    for (let i = 0; i < 5; i++) expect((await add(id, { ...HOME, line2: `Flat ${i}` })).status).toBe(201);
    expect(await add(id)).toMatchObject({ status: 409, body: { code: 'address_limit' } });
    await expect(shop((tx) => saveAddressTx(tx, buyer(id), { address: HOME }))).rejects.toMatchObject({ code: 'address_limit' });

    for (let round = 0; round < 3; round++) {
      const both = await contact();
      for (let i = 0; i < 4; i++) await seed(both);
      const [ours, shops] = await Promise.all([add(both, { ...HOME, line2: 'Flat 9' }).then((r) => r.status === 201),
        shop((tx) => saveAddressTx(tx, buyer(both), { address: HOME })).then(() => true, () => false)]);
      expect([ours, shops].filter(Boolean)).toHaveLength(1);
      expect(await stored(both)).toHaveLength(5);
    }
  });

  it('a repeated add saves and audits it once, also at the same moment and with the list full; the shop still keeps what the buyer saves', async () => {
    const id = await contact();
    for (let i = 0; i < 4; i++) await seed(id, `City ${i}`);
    const twice = await Promise.all([add(id), add(id, { ...HOME, name: ' Asha Rao ', phone: '+91 98123-45678', state_code: '29' })]);
    expect(twice.map((r) => [r.status, r.body.addresses.length])).toEqual([[201, 5], [201, 5]]);
    expect(await add(id)).toMatchObject({ status: 201, body: { addresses: { length: 5 } } });
    expect(await audits(id)).toHaveLength(1);
    expect((await add(id, { ...HOME, instructions: null })).status).toBe(409);
    // Another customer's same address is no repeat.
    const other = await contact();
    expect((await add(other)).status).toBe(201);
    expect(await shop((tx) => saveAddressTx(tx, buyer(other), { address: HOME }))).toHaveLength(2);
  });

  it('shows all eight of a merged contact, changes any of them and adds no ninth; the shop still shows five', async () => {
    const kept = await contact(), merged = await contact();
    for (let i = 0; i < 4; i++) { await seed(kept, `Kept ${i}`); await seed(merged, `Merged ${i}`); }
    await q("UPDATE contacts SET phone='' WHERE id=$1", [merged]);
    await mergeContacts({ accountId: a.accountId, userId: owner.userId, role: 'owner' }, kept, merged);
    const shown = (await list(kept)).body.addresses as { id: string }[];
    expect(shown).toHaveLength(8);
    expect((await add(kept)).status).toBe(409);
    expect((await change(kept, shown[7].id, { ...HOME, city: 'Last' })).body.addresses).toHaveLength(8);
    expect((await order(kept, { address_id: shown[7].id })).body.order.shipping_address.city).toBe('Last');
    expect(await shop((tx) => listAddressesTx(tx, buyer(kept)))).toHaveLength(5);
    expect((await remove(kept, shown[0].id)).body.addresses).toHaveLength(7);
  });

  it('a masked member reads them without the number and changes nothing; "Deliver to" works and keeps the real number', async () => {
    const id = await contact(), saved = await seed(id);
    await q('UPDATE shop_customer_addresses SET instructions=$2 WHERE id=$1', [saved, HOME.instructions]);
    await mask(true);
    try {
      const seen = await list(id);
      expect(seen).toMatchObject({ status: 200, body: { can_change: false, addresses: [{ id: saved, line1: '12 MG Road' }] } });
      expect(JSON.stringify(seen.body)).not.toContain('9812345678');
      expect([(await add(id)).status, (await change(id, saved)).status, (await remove(id, saved)).status]).toEqual([403, 403, 403]);
      const made = await order(id, { address_id: saved });
      expect(made.status).toBe(201);
      expect(made.body.order.shipping_address.phone).toMatch(/•/);
      expect(JSON.stringify(made.body)).not.toContain('9812345678');
      expect((await q('SELECT shipping_address FROM orders WHERE id=$1', [made.body.order.id]))[0].shipping_address.phone).toBe('+919812345678');
    } finally {
      await mask(false);
    }
    expect(await audits(id)).toEqual([]);
  });

  it('is for agents of the area Shop: not a viewer, not a role without Shop or with only a look at it', async () => {
    const id = await contact(), saved = await seed(id);
    const all = async (user: FixtureUser) => [(await list(id, user)).status, (await add(id, HOME, user)).status, (await change(id, saved, HOME, user)).status,
      (await remove(id, saved, user)).status, (await order(id, { address_id: saved }, user)).status];
    expect(await all(viewer)).toEqual([403, 403, 403, 403, 403]);
    try {
      for (const shopLevel of ['none', 'viewer']) {
        await setCustomRole(agent, { base: 'agent', access: { contacts: 'admin', chats: 'agent', shop: shopLevel } });
        expect(await all(agent), shopLevel).toEqual([403, 403, 403, 403, 403]);
      }
      // Shop without Contacts: works, with the numbers masked and so read only.
      await setCustomRole(agent, { base: 'agent', access: { contacts: 'none', shop: 'agent' } });
      expect(await list(id)).toMatchObject({ status: 200, body: { can_change: false } });
      expect((await add(id)).status).toBe(403);
    } finally {
      await setCustomRole(agent, null);
    }
    expect(await stored(id)).toHaveLength(1);
  });

  it('switched off: every route answers 404, a new order knows no address, and the answers other screens read are as before', async () => {
    const id = await contact(), saved = await seed(id);
    const ctx = { accountId: a.accountId, userId: agent.userId, role: 'agent' as const };
    const options = () => call(agent, optionsRoute, 'GET', '/api/commerce/orders/manual-options', {});
    expect((await contactOverview(ctx, id))?.contact_addresses).toBe(true);
    expect((await options()).body.contact_addresses).toBe(true);
    vi.stubEnv('CONTACT_ADDRESSES_ENABLED', '');
    expect([(await list(id)).status, (await add(id)).status, (await change(id, saved)).status, (await remove(id, saved)).status]).toEqual([404, 404, 404, 404]);
    expect(await order(id, { address_id: saved })).toMatchObject({ status: 400, body: { code: 'invalid' } });
    expect((await order(id)).body.order.shipping_address).toBeNull();
    expect(await contactOverview(ctx, id)).not.toHaveProperty('contact_addresses');
    expect(Object.keys((await options()).body)).toEqual(['currency', 'variants']);
  });

  describe('"Deliver to" on a new order', () => {
    const totals = (id: string) => q('SELECT subtotal_minor, discount_minor, shipping_minor, tax_minor, total_minor FROM orders WHERE id=$1', [id]);

    it('copies this contact\'s address at the same total; a repeated click makes one order; later changes leave the order alone', async () => {
      const id = await contact(), saved = await seed(id);
      const plain = await order(id), request = { address_id: saved, client_request_id: randomUUID() };
      expect(plain.body.order.shipping_address).toBeNull();
      const [first, again] = await Promise.all([order(id, request), order(id, request)]);
      expect([first.status, again.status].sort()).toEqual([200, 201]);
      const orderId = first.body.order.id;
      expect(again.body.order.id).toBe(orderId);
      expect(await totals(orderId)).toEqual(await totals(plain.body.order.id));
      expect((await totals(orderId))[0]).toMatchObject({ shipping_minor: '0', total_minor: '259800' });
      const copy = { name: 'Asha Rao', phone: '+919812345678', line1: '12 MG Road', line2: null, city: 'Bengaluru', state: 'Karnataka', state_code: '29', postal_code: '560001', country: 'IN', instructions: null };
      const kept = async () => (await q('SELECT shipping_address FROM orders WHERE id=$1', [orderId]))[0].shipping_address;
      expect(await kept()).toEqual(copy);
      expect((await q("SELECT metadata FROM audit_logs WHERE action='order.manual_created' AND resource_id=$1", [orderId]))[0].metadata.address_id).toBe(saved);
      await change(id, saved, { ...HOME, city: 'Mysuru' });
      await remove(id, saved);
      expect(await kept()).toEqual(copy);
      // A price or an address in the body is still refused.
      for (const extra of [{ shipping_address: HOME }, { address_id: HOME }, { address_id: saved, total_minor: 1 }]) expect((await order(id, extra)).status).toBe(400);
    });

    it('refuses the address of another contact or workspace and makes nothing; a counter sale takes none', async () => {
      const id = await contact(), others = await seed(await contact()), foreigns = await seed(await contact(b), 'Delhi', b);
      for (const addressId of [others, foreigns, randomUUID()])
        expect(await order(id, { address_id: addressId })).toMatchObject({ status: 404, body: { code: 'address_not_found' } });
      const own = await seed(id);
      expect((await call(owner, counterRoute, 'POST', '/api/commerce/orders/counter', {}, { contact_id: id, method: 'cash', address_id: own,
        client_request_id: randomUUID(), lines: [{ variant_id: variant, qty: 1 }] })).status).toBe(400);
      expect(await q('SELECT id FROM orders WHERE contact_id=$1', [id])).toEqual([]);
    });

    it('an edit of the order adds no delivery charge', async () => {
      const id = await contact(), saved = await seed(id);
      const orderId = (await order(id, { address_id: saved })).body.order.id;
      await editOrder({ accountId: a.accountId, userId: agent.userId, role: 'agent' }, orderId, { expectedVersion: 0, clientRequestId: randomUUID(),
        lines: [{ variantId: variant, qty: 3 }], reason: 'One more', refundedOutside: false });
      expect((await totals(orderId))[0]).toMatchObject({ shipping_minor: '0', total_minor: '389700' });
    });

    it('an address without a state code, as both forms save a new one, prints like the shop\'s: no split, the same tax', async () => {
      const plain = { ...HOME, state_code: null, instructions: null };
      const ours = await contact(), shops = await contact();
      await add(ours, plain);
      await shop((tx) => saveAddressTx(tx, buyer(shops), { address: plain }));
      const papers = [];
      for (const id of [ours, shops]) {
        const orderId = (await order(id, { address_id: (await stored(id))[0].id })).body.order.id;
        const { paymentId } = await recordOfflinePayment({ accountId: a.accountId, userId: owner.userId, role: 'owner' }, orderId,
          { amount: '2598.00', method: 'cash', reference: null, clientRequestId: randomUUID() });
        const doc = await shop((tx) => issueReceiptTx(tx, a.accountId, paymentId));
        papers.push((await q('SELECT address, total_minor::int AS total, tax_minor::int AS tax, cgst_minor::int AS cgst, sgst_minor::int AS sgst, igst_minor::int AS igst FROM commerce_documents WHERE id=$1', [doc]))[0]);
      }
      expect(papers[0]).toEqual(papers[1]);
      expect(papers[0]).toMatchObject({ address: { state: 'Karnataka' }, total: 259800, cgst: 0, sgst: 0, igst: 0 });
      expect(papers[0].tax).toBeGreaterThan(0);
    });

    it('a courier can take the parcel, and the public tracking page shows only the town and the postal code', async () => {
      const id = await contact(), saved = await seed(id), plain = (await order(id)).body.order.id;
      const orderId = (await order(id, { address_id: saved })).body.order.id;
      const [row] = await q('SELECT shipping_address FROM orders WHERE id=$1', [orderId]);
      expect(shippableAddress(row.shipping_address)).toMatchObject({ name: 'Asha Rao', line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', postal_code: '560001', phone: '9812345678' });
      const track = (o: string) => shop((tx) => loadOrderTrackingTx(tx, a.accountId, o));
      const page = await track(orderId);
      expect(page?.deliveryTo).toEqual({ city: 'Bengaluru', postalCode: '560001' });
      expect(JSON.stringify(page)).not.toMatch(/Asha|MG Road|9812345678/);
      expect(await track(plain)).toEqual({ ...page, deliveryTo: null, reference: expect.any(String), placedAt: expect.any(String), timeline: expect.any(Array) });
    });

    it('the receipt and the tax invoice show the address, with the tax split by its state and the same total', async () => {
      const paper = async (stateCode: string, invoice: boolean) => {
        const id = await contact(), saved = await seed(id);
        await q('UPDATE shop_customer_addresses SET state_code=$2 WHERE id=$1', [saved, stateCode]);
        const orderId = (await order(id, { address_id: saved })).body.order.id;
        if (invoice) await q("UPDATE orders SET buyer_gstin='27AAPFU0939F1ZV', buyer_legal_name='Asha Traders' WHERE id=$1", [orderId]);
        const { paymentId } = await recordOfflinePayment({ accountId: a.accountId, userId: owner.userId, role: 'owner' }, orderId,
          { amount: '2598.00', method: 'cash', reference: null, clientRequestId: randomUUID() });
        const doc = await shop((tx) => (invoice ? issueTaxInvoiceTx(tx, a.accountId, orderId, paymentId) : issueReceiptTx(tx, a.accountId, paymentId)));
        return (await q('SELECT kind, address, shipping_minor::int AS shipping, total_minor::int AS total, tax_minor::int AS tax, cgst_minor::int AS cgst, sgst_minor::int AS sgst, igst_minor::int AS igst FROM commerce_documents WHERE id=$1', [doc]))[0];
      };
      const same = await paper('29', false), away = await paper('27', false), invoice = await paper('27', true);
      expect(same).toMatchObject({ kind: 'receipt', shipping: 0, total: 259800, igst: 0 });
      expect(same.cgst + same.sgst).toBe(same.tax);
      expect(away).toMatchObject({ total: 259800, tax: same.tax, igst: same.tax, cgst: 0, sgst: 0 });
      expect(invoice).toMatchObject({ kind: 'tax_invoice', total: 259800, tax: same.tax, igst: same.tax });
      for (const doc of [same, away, invoice]) expect(doc.address).toMatchObject({ name: 'Asha Rao', line1: '12 MG Road', city: 'Bengaluru', postal_code: '560001' });
      // The number is not printed.
      expect(JSON.stringify([same, away, invoice])).not.toContain('9812345678');
    });
  });

  it('an erased contact takes its addresses along; the order keeps its copy, as a checkout order does', async () => {
    const id = await contact(), other = await contact(), saved = await seed(id), others = await seed(other);
    const orderId = (await order(id, { address_id: saved })).body.order.id;
    const checkout = (await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,priced_at,shipping_address)
      VALUES($1,'storefront',$2,'INR',1000,0,0,true,1000,'confirmed',now(),$3) RETURNING id::text`, [a.accountId, id, { city: 'Checkout' }]))[0].id;
    await runContactErasure(a.accountId, { contactId: id, requestedBy: owner.userId });
    expect([await stored(id), await stored(other)]).toEqual([[], [{ id: others, city: 'Bengaluru' }]]);
    const rows = await q('SELECT contact_id, shipping_address FROM orders WHERE id = ANY($1::uuid[])', [[orderId, checkout]]);
    expect(rows.map((r) => [r.contact_id, r.shipping_address.city]).sort()).toEqual([[null, 'Bengaluru'], [null, 'Checkout']]);
  });
});
