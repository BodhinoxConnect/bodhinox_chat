// A07 (149 and 155): usernames in the contact export, the public API and the contact webhooks, on a real PostgreSQL with the
// constrained roles. Switched off, the file and the JSON are the bytes of before, written out here in full.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GET as contactsRoute, POST as createRoute } from '@/app/api/v1/contacts/route';
import { GET as contactRoute } from '@/app/api/v1/contacts/[id]/route';
import { GET as listContactsRoute } from '@/app/api/v1/lists/[id]/contacts/route';
import { generateApiKey } from '@/lib/api-keys/keys';
import { exportContactsCsv } from '@/lib/audience/export';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { handleWebhookRecordEventJob } from '@/lib/webhooks/record-event';
import { encrypt } from '@/lib/whatsapp/encryption';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const insert = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text AS id`, values))[0].id;
const on = () => vi.stubEnv('CONTACT_TOOLS_ENABLED', 'true');
const run = randomUUID().slice(0, 8), digits = String(Date.now()).slice(-8);

describe.skipIf(!fixtureDatabaseUrls())('[A07] usernames in the export, the public API and contact webhooks', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  let serial = 0;
  let shops: string[] = [], shopB = '', key = '', keyB = '', tagId = '', listId = '';
  let waOnly = '', both = '', plain = '', formula = '', theirs = '';

  const contact = (t: TenantFixture, day: number, name: string | null, phone: string, waUsername: string | null = null) => insert(
    'INSERT INTO contacts(account_id,user_id,name,phone,wa_username,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$6)',
    [t.accountId, t.users.owner.userId, name, phone, waUsername, `2026-01-0${day}T00:00:00Z`]);
  const shop = (t: TenantFixture, n: number) => insert(
    'INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,$3,$4,$5)',
    [t.accountId, `178${n}${digits}00000`, `shop${n}`, 'not-used', t.users.owner.userId]);
  const identity = (t: TenantFixture, contactId: string, account: string, username: string | null, day: number) => insert(
    "INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id,username,created_at) VALUES($1,$2,'instagram',$3,$4,$5,$6)",
    [t.accountId, contactId, account, `9${digits}${(serial += 1)}`, username, `2026-02-0${day}T00:00:00Z`]);
  const newKey = async (t: TenantFixture) => {
    const made = generateApiKey();
    await insert('INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,$3,$4,$5,$6)',
      [t.accountId, t.users.owner.userId, 'a07', made.prefix, made.hash, ['contacts:read', 'contacts:write', 'lists:read']]);
    return made.plaintext;
  };
  const exported = async (contactIds: string[]) => (await exportContactsCsv(a.users.admin.context, { contactIds })).csv;
  const page = (query: string, as = key) => contactsRoute(apiKeyRequest(as, 'GET', `/api/v1/contacts?${query}`));
  const one = (id: string, as = key) => contactRoute(apiKeyRequest(as, 'GET', `/api/v1/contacts/${id}`), { params: Promise.resolve({ id }) });
  type Listed = { data: { id: string; wa_username?: string | null; instagram_usernames?: string[] }[]; meta: { next_cursor: string | null } };
  const search = async (text: string, more = '', as = key) => {
    const response = await page(`search=${encodeURIComponent(text)}${more}`, as);
    expect(response.status).toBe(200);
    return await response.json() as Listed;
  };
  const found = async (text: string, more = '', as = key) => (await search(text, more, as)).data.map((row) => row.id);

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'a07names' }));
    shops = [await shop(a, 1), await shop(a, 2), await shop(a, 3)];
    shopB = await shop(b, 4);
    [key, keyB] = [await newKey(a), await newKey(b)];
    waOnly = await contact(a, 1, null, '', `wa.${run}`);
    both = await contact(a, 2, 'Both', `9198${digits}`, `asha_${run}`);
    // Two names, the newer one stored first; the third account knows the first name again; an identity without a name.
    await identity(a, both, shops[1], `second_${run}`, 5);
    await identity(a, both, shops[0], `first_${run}`, 1);
    await identity(a, both, shops[2], `first_${run}`, 6);
    plain = await contact(a, 3, `Plain ${run}`, `9197${digits}`);
    await identity(a, plain, shops[0], null, 1);
    formula = await contact(a, 4, 'Formula', '', '=HYPERLINK("x")');
    await identity(a, formula, shops[0], '@sum', 1);
    theirs = await contact(b, 1, 'Theirs', '', `wa.${run}`);
    await identity(b, theirs, shopB, `first_${run}`, 1);
    tagId = await insert('INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,$3,$4)', [a.accountId, a.users.owner.userId, `t-${run}`, '#fff']);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, both, tagId]);
    listId = await insert('INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,$3)', [a.accountId, a.users.owner.userId, `l-${run}`]);
    for (const id of [waOnly, both]) await q('INSERT INTO contact_list_members(account_id,list_id,contact_id) VALUES($1,$2,$3)', [a.accountId, listId, id]);
    await q('DELETE FROM custom_fields WHERE account_id=$1', [a.accountId]);
    const field = await insert("INSERT INTO custom_fields(account_id,user_id,field_name) VALUES($1,$2,'Tier')", [a.accountId, a.users.owner.userId]);
    await q("INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,'Gold')", [a.accountId, both, field]);
    await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'UTC') ON CONFLICT (account_id) DO UPDATE SET timezone='UTC'", [a.accountId]);
  }, 60_000);
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  const HEADER = '"Name","Phone","Email","Company","Tags","Opted out at","Blocked at","Created at","City","Tier"';
  const rowOf = (name: string, phone: string, tags: string, day: number, tier: string) =>
    `"${name}","${phone}","","","${tags}","","","2026-01-0${day}T00:00:00+00:00","","${tier}"`;

  it('switched off, the file has the bytes of before', async () => {
    vi.stubEnv('CONTACT_TOOLS_ENABLED', '');
    expect(await exported([waOnly, both])).toBe(`\uFEFF${HEADER}\r\n${rowOf('', '', '', 1, '')}\r\n${rowOf('Both', `9198${digits}`, `t-${run}`, 2, 'Gold')}\r\n`);
  });

  it('switched on, the two columns stand last, after the custom fields, and formulas stay text', async () => {
    on();
    const lines = (await exported([waOnly, both, plain, formula])).slice(1).split('\r\n');
    expect(lines).toEqual([
      `${HEADER},"WhatsApp username","Instagram usernames"`,
      `${rowOf('', '', '', 1, '')},"wa.${run}",""`,
      `${rowOf('Both', `9198${digits}`, `t-${run}`, 2, 'Gold')},"asha_${run}","first_${run}; second_${run}"`,
      `${rowOf(`Plain ${run}`, `9197${digits}`, '', 3, '')},"",""`,
      `${rowOf('Formula', '', '', 4, '')},"'=HYPERLINK(""x"")","'@sum"`,
      '',
    ]);
    // Contacts of another workspace are not in the file.
    expect(await exported([theirs])).toBe(`\uFEFF${HEADER},"WhatsApp username","Instagram usernames"\r\n`);
  });

  const json = (id: string, name: string | null, phone: string, day: number, tags: unknown[] = []) => ({
    id, phone, name, email: null, company: null, avatar_url: null, tags, created_at: `2026-01-0${day}T00:00:00+00:00`, updated_at: `2026-01-0${day}T00:00:00+00:00`,
  });
  const bothJson = () => json(both, 'Both', `9198${digits}`, 2, [{ id: tagId, name: `t-${run}`, color: '#fff' }]);

  it('switched off, the JSON has the bytes of before and a username is not found', async () => {
    vi.stubEnv('CONTACT_TOOLS_ENABLED', '');
    expect(await (await page(`search=9198${digits}`)).text()).toBe(JSON.stringify({ data: [bothJson()], meta: { next_cursor: null } }));
    expect(await (await one(both)).text()).toBe(JSON.stringify({ data: { ...bothJson(), custom_fields: { Tier: 'Gold' } } }));
    expect(await found(`asha_${run}`)).toEqual([]);
    expect(await found(`first_${run}`)).toEqual([]);
  });

  it('switched on, every answer with a contact carries both, after the fields of before', async () => {
    on();
    vi.stubEnv('API_V1_EXTRAS_ENABLED', 'true');
    const names = { wa_username: `asha_${run}`, instagram_usernames: [`first_${run}`, `second_${run}`] };
    expect(await (await page(`search=9198${digits}`)).text()).toBe(JSON.stringify({ data: [{ ...bothJson(), ...names }], meta: { next_cursor: null } }));
    expect(await (await one(both)).text()).toBe(JSON.stringify({ data: { ...bothJson(), ...names, custom_fields: { Tier: 'Gold' } } }));
    expect((await (await one(waOnly)).json()).data).toEqual({ ...json(waOnly, null, '', 1), wa_username: `wa.${run}`, instagram_usernames: [], custom_fields: { Tier: null } });
    expect((await (await one(plain)).json()).data).toMatchObject({ wa_username: null, instagram_usernames: [] });
    const existing = await createRoute(apiKeyRequest(key, 'POST', '/api/v1/contacts', { phone: `+9198${digits}` }));
    expect([existing.status, (await existing.json()).data]).toEqual([200, { ...bothJson(), ...names }]);
    const inList = await listContactsRoute(apiKeyRequest(key, 'GET', `/api/v1/lists/${listId}/contacts`), { params: Promise.resolve({ id: listId }) });
    expect((await inList.json()).data).toEqual([{ ...bothJson(), ...names }, { ...json(waOnly, null, '', 1), wa_username: `wa.${run}`, instagram_usernames: [] }]);
    // The page without a search.
    const all = await (await page('limit=100')).json() as Listed;
    expect(all.data.find((row) => row.id === both)).toEqual({ ...bothJson(), ...names });
    expect(all.data.every((row) => 'wa_username' in row && Array.isArray(row.instagram_usernames))).toBe(true);
  });

  it('search finds a username with or without @, in parts and in any case, and still name and number', async () => {
    on();
    for (const text of [`asha_${run}`, `@asha_${run}`, `ASHA_${run}`, `second_${run}`, `@first_${run}`, `9198${digits}`]) expect(await found(text), text).toEqual([both]);
    expect(await found(`wa.${run}`)).toEqual([waOnly]);
    expect(await found(`Plain ${run}`)).toEqual([plain]);
    // _ in a username is a letter, not "any letter".
    expect(await found(`wa_${run}`)).toEqual([]);
    // A lone @ is no username search: only names with an @.
    expect(await found('@')).toEqual([]);
  });

  it('search keeps the tag filter and pages newest first without gaps', async () => {
    on();
    expect(await found(run)).toEqual([plain, both, waOnly]);
    expect(await found(run, `&tag=${tagId}`)).toEqual([both]);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const body: Listed = await search(run, `&limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...body.data.map((row) => row.id));
      cursor = body.meta.next_cursor;
    } while (cursor && seen.length < 10);
    expect(seen).toEqual([plain, both, waOnly]);
  });

  it("another workspace's key finds and reads only its own", async () => {
    on();
    expect(await found(`first_${run}`, '', keyB)).toEqual([theirs]);
    expect(await found(`wa.${run}`, '', keyB)).toEqual([theirs]);
    expect(await found(`asha_${run}`, '', keyB)).toEqual([]);
    expect(await found(run, `&tag=${tagId}`, keyB)).toEqual([]);
    expect((await one(both, keyB)).status).toBe(404);
  });

  it('reads the names of a page with one query, however many contacts it has', async () => {
    on();
    const prisma = getWorkerPrisma();
    const counted = async (query: string, rows: number) => {
      const spy = vi.spyOn(prisma, '$transaction');
      try {
        expect((await (await page(query)).json() as Listed).data).toHaveLength(rows);
        return spy.mock.calls.length;
      } finally { spy.mockRestore(); }
    };
    const single = await counted('limit=1', 1);
    expect(single).toBeGreaterThan(0);
    expect(await counted('limit=4', 4)).toBe(single);
  });

  it('a failed search logs no search text', async () => {
    on();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await page(`search=secret${run}&tag=nope`)).status).toBe(500);
      expect(logged.mock.calls.length).toBeGreaterThan(0);
      expect(logged.mock.calls.flat().map((part) => (part instanceof Error ? `${part.message} ${part.stack}` : JSON.stringify(part))).join()).not.toContain(`secret${run}`);
    } finally { logged.mockRestore(); }
  });

  it('contact webhooks carry them only while the switch is on, and never those of another workspace', async () => {
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    await insert('INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,is_active,channels) VALUES($1,$2,$3,$4,$5,true,$6)',
      [a.accountId, a.users.owner.userId, 'https://hooks.example.com/a07', encrypt('whsec_test'), ['contact.updated', 'contact.tag_added'], ['whatsapp']]);
    const sent = async (payload: Record<string, string>) => {
      await q("DELETE FROM jobs WHERE type='webhook.delivery' AND tenant_id=$1", [a.accountId]);
      await handleWebhookRecordEventJob(a.accountId, { ...payload, key: randomUUID() });
      const rows = await q<{ body: string }>("SELECT payload->>'payload' AS body FROM jobs WHERE type='webhook.delivery' AND tenant_id=$1", [a.accountId]);
      return rows.map((row) => JSON.stringify(JSON.parse(row.body).data));
    };
    vi.stubEnv('CONTACT_TOOLS_ENABLED', '');
    expect(await sent({ event: 'contact.updated', contactId: both })).toEqual([JSON.stringify({ contact_id: both, contact: bothJson() })]);
    on();
    const names = { wa_username: `asha_${run}`, instagram_usernames: [`first_${run}`, `second_${run}`] };
    expect(await sent({ event: 'contact.updated', contactId: both })).toEqual([JSON.stringify({ contact_id: both, contact: { ...bothJson(), ...names } })]);
    expect(JSON.parse((await sent({ event: 'contact.tag_added', contactId: both, tagId }))[0]).contact).toEqual({ ...bothJson(), ...names });
    expect(await sent({ event: 'contact.updated', contactId: theirs })).toEqual([]);
  });
});
