// A07 (152) on PostgreSQL: an archived contact is in no audience, with CONTACT_ARCHIVE_ENABLED on and off; the table and the export follow
// the switch; a flow's condition, the search and the public API still find the person. Audiences of one file each (win-back, date flows,
// customer groups, API campaigns, ad audiences, the backup SMS) have their archived person in that file's own test.
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { GET as preferencesRoute } from '@/app/api/account/preferences/contacts-columns/route';
import { GET as viewRoute } from '@/app/api/contacts/bulk/view/route';
import { GET as exportRoute } from '@/app/api/contacts/export/route';
import { GET as apiContactsRoute } from '@/app/api/v1/contacts/route';
import { GET as apiListRoute } from '@/app/api/v1/lists/[id]/contacts/route';
import { GET as apiSegmentRoute } from '@/app/api/v1/segments/[id]/contacts/route';
import { generateApiKey } from '@/lib/api-keys/keys';
import { freezeSegment, handleFreezeSegmentJob } from '@/lib/audience/freeze';
import { listContacts, listLists } from '@/lib/audience/lists';
import { contactInSegment } from '@/lib/audience/membership';
import { previewAudience, segmentCards, segmentContacts } from '@/lib/audience/segments';
import { audienceSource, campaignReach } from '@/lib/broadcasts/create-campaign';
import { previewCampaignAudience } from '@/lib/commerce/email-campaigns';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { scheduledAudienceRecipients, segmentRecipients } from '@/lib/jobs/scheduled-audience';
import { createAdminClient } from '@/lib/data/admin';
import { searchContacts } from '@/lib/search/contacts';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const insert = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text AS id`, values))[0].id;
const digits = String(Date.now()).slice(-7);

describe.skipIf(!fixtureDatabaseUrls())('archived contacts in audiences (A07)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  let here = '', away = '', tag = '', field = '', segment = '', list = '', key = '';
  let everybody: unknown;
  const phones = { here: `9198${digits}1`, away: `9198${digits}2` };
  const agent = () => a.users.agent.context;

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'archaud' }));
    await q('DELETE FROM contacts WHERE account_id=$1', [a.accountId]);
    const by = a.users.owner.userId;
    const person = async (name: 'here' | 'away') => {
      const id = await insert('INSERT INTO contacts(account_id,user_id,name,phone,email,company,archived_at,archived_by,sms_opted_in_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now())',
        [a.accountId, by, `Asha ${name}`, `+${phones[name]}`, `${name}.${digits}@example.invalid`, 'Shop', name === 'away' ? new Date() : null, name === 'away' ? by : null]);
      return id;
    };
    [here, away] = [await person('here'), await person('away')];
    tag = await insert('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3)', [a.accountId, by, `VIP ${digits}`]);
    field = await insert("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,'text')", [a.accountId, by, `City ${digits}`]);
    const filter = { conditions: [{ field: 'company', op: 'contains', value: 'shop' }] };
    // An "any" segment: the archived person must stay out of every branch.
    everybody = { match: 'any', conditions: [...filter.conditions, { field: 'tags', op: 'has_any', tagIds: [tag] }] };
    segment = await insert('INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4)', [a.accountId, by, `Seg ${digits}`, JSON.stringify(everybody)]);
    list = await insert('INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,$3)', [a.accountId, by, `List ${digits}`]);
    const instagram = await insert('INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,$3,$4,$5)', [a.accountId, `83${digits}`, 'shop', 'not-used', by]);
    for (const id of [here, away]) {
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, id, tag]);
      await q('INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)', [a.accountId, id, field, 'Pune']);
      await q('INSERT INTO contact_list_members(account_id,list_id,contact_id) VALUES($1,$2,$3)', [a.accountId, list, id]);
      await q("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4)", [a.accountId, by, id, instagram]);
    }
    const made = generateApiKey();
    await q('INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,$3,$4,$5,$6)',
      [a.accountId, by, 'a07', made.prefix, made.hash, ['contacts:read', 'lists:read', 'segments:read']]);
    key = made.plaintext;
  }, 120_000);
  beforeEach(() => vi.stubEnv('API_V1_EXTRAS_ENABLED', 'true'));
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  const audiences = () => [{ type: 'all' }, { type: 'tags', tagIds: [tag] }, { type: 'segment', segmentId: segment }, { type: 'list', listId: list },
    { type: 'custom_field', customField: { fieldId: field, operator: 'is', value: 'Pune' } },
    { type: 'csv', csvContacts: [{ phone: phones.here, values: {} }, { phone: phones.away, values: {} }], consentConfirmed: true }];

  describe.each([['on', 'true'], ['off', '']])('with the switch %s', (_name, value) => {
    beforeEach(() => vi.stubEnv('CONTACT_ARCHIVE_ENABLED', value));

    it.each(['whatsapp', 'instagram', 'sms'] as const)('%s campaigns leave the person out: all, tags, segment, list, custom field and CSV', async (channel) => {
      for (const audience of audiences()) {
        const ids = await withTenant(agent(), async (tx) => {
          const { from, where } = await audienceSource(tx, agent(), { audience: audience as never }, channel);
          return (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT c.id::text AS id FROM ${from} WHERE ${where}`)).map((row) => row.id);
        });
        expect(ids, audience.type).toEqual([here]);
        if (channel === 'whatsapp') expect((await campaignReach(agent(), { audience, whatsappConfigId: a.whatsappConfigId })).count, audience.type).toBe(1);
      }
    });

    it('scheduled rules and flows leave the person out', async () => {
      const db = createAdminClient({ accountId: a.accountId, role: 'owner' });
      for (const audience of audiences().filter((entry) => !['csv', 'list'].includes(entry.type)))
        expect(await scheduledAudienceRecipients(db, a.accountId, audience, Prisma.sql`true`), audience.type).toEqual([here]);
      expect(await segmentRecipients(a.accountId, segment)).toEqual([{ id: here }]);
    });

    it('segments, lists, a frozen segment and shop emails leave the person out, and the counts match', async () => {
      expect((await previewAudience(agent(), { filter: everybody })).total).toBe(1);
      expect((await segmentContacts(agent(), segment, { offset: 0, limit: 50 }))!.contacts.map((row) => (row as { id: string }).id)).toEqual([here]);
      expect(JSON.stringify(await segmentCards(agent()))).not.toContain(away);
      expect((await listContacts(agent(), list, { offset: 0, limit: 50 }))!.contacts.map((row) => (row as { id: string }).id)).toEqual([here]);
      expect((await listLists(agent())).find((row) => row.id === list)!.member_count).toBe(1);
      for (const inline of [true, false]) {
        const frozen = await freezeSegment(agent(), segment, new Date(), inline ? undefined : 0);
        expect(frozen.queued).toBe(!inline);
        if (!inline) await handleFreezeSegmentJob(a.accountId, (await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='audience.freeze_segment' ORDER BY created_at DESC LIMIT 1", [a.accountId]))[0].payload, { attempts: 1, maxAttempts: 5 });
        expect(await q('SELECT contact_id::text AS id FROM contact_list_members WHERE list_id=$1', [frozen.list.id])).toEqual([{ id: here }]);
        await q('DELETE FROM contact_lists WHERE id=$1', [frozen.list.id]);
      }
      for (const id of [null, segment]) expect((await previewCampaignAudience(a.users.admin.context, id)).audience).toBe(1);
    });

    it("the public API's lists and segments leave the person out; search, one contact and a flow's condition still find the person", async () => {
      const ids = async (response: Response) => ((await response.json()).data as { id: string; archived_at?: string | null }[]).map((row) => row.id).sort();
      expect(await ids(await apiListRoute(apiKeyRequest(key, 'GET', `/api/v1/lists/${list}/contacts`), { params: Promise.resolve({ id: list }) }))).toEqual([here]);
      expect(await ids(await apiSegmentRoute(apiKeyRequest(key, 'GET', `/api/v1/segments/${segment}/contacts`), { params: Promise.resolve({ id: segment }) }))).toEqual([here]);
      const page = (await (await apiContactsRoute(apiKeyRequest(key, 'GET', '/api/v1/contacts'))).json()).data as { id: string; archived_at?: string | null }[];
      expect(page.map((row) => row.id).sort()).toEqual([here, away].sort());
      const [gone, there] = [away, here].map((id) => page.find((row) => row.id === id)!);
      if (value) {
        expect(there.archived_at).toBeNull();
        expect(Date.parse(gone.archived_at!)).toBeGreaterThan(0);
      } else for (const row of page) expect(row).not.toHaveProperty('archived_at');
      expect((await searchContacts(agent(), { q: 'Asha' })).contacts.map((row) => row.id).sort()).toEqual([here, away].sort());
      expect(await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => contactInSegment(tx, a.accountId, segment, away), getWorkerPrisma())).toBe(true);
    });

    it('the table and the export follow the switch', async () => {
      const view = async (query = '') => {
        const response = await callRoute(viewRoute, await signedRequest(a.users.agent, 'GET', `/api/contacts/bulk/view${query}`));
        const body = await response.json();
        return response.status === 200 ? (body.contacts as { id: string; archived_at: string | null }[]).map((row) => [row.id, row.archived_at !== null]).sort() : response.status;
      };
      const csv = async (query = '') => {
        const response = await callRoute(exportRoute, await signedRequest(a.users.admin, 'GET', `/api/contacts/export${query}`));
        const text = await response.text();
        return response.status === 200 ? [text.includes(phones.here), text.includes(phones.away)] : response.status;
      };
      const both = [[here, false], [away, true]].sort();
      expect(await view()).toEqual(value ? [[here, false]] : both);
      expect(await view('?search=Asha&channel=whatsapp')).toEqual(value ? [[here, false]] : both);
      expect(await view('?archived=1')).toEqual(value ? [[away, true]] : 400);
      expect(await csv()).toEqual([true, !value]);
      expect(await csv('?archived=1')).toEqual(value ? [false, true] : 400);
      // Segments and lists follow the table as well; chosen people are always taken.
      for (const query of [`?segmentId=${segment}`, `?listId=${list}`]) expect(await csv(query)).toEqual([true, !value]);
      expect(await csv(`?ids=${away}`)).toEqual([false, true]);
      const preferences = await (await callRoute(preferencesRoute, await signedRequest(a.users.agent, 'GET', '/api/account/preferences/contacts-columns'))).json();
      expect(preferences.contact_archive).toBe(value ? true : undefined);
    });
  });

  it("another workspace's view and export of archived contacts have only their own", async () => {
    vi.stubEnv('CONTACT_ARCHIVE_ENABLED', 'true');
    const theirs = await insert("INSERT INTO contacts(account_id,user_id,name,phone,archived_at) VALUES($1,$2,'Theirs',$3,now())", [b.accountId, b.users.owner.userId, `+9197${digits}9`]);
    const body = await (await callRoute(viewRoute, await signedRequest(b.users.agent, 'GET', '/api/contacts/bulk/view?archived=1'))).json();
    expect((body.contacts as { id: string }[]).map((row) => row.id)).toEqual([theirs]);
  });
});
