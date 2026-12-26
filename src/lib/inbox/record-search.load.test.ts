// A03, 195: the inbox search of people, notes and tickets in a workspace with many notes. It has no index for the text of
// notes; this shows that reading them stays well inside the search's 5 seconds (it throws when it does not).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { searchInboxRecords, type RecordSearchContext } from './record-search';

const CHATS = 5_000, NOTES = 100_000;

describe.skipIf(!fixtureDatabaseUrls())('record search with many notes', { timeout: 240_000 }, () => {
  let pair: TenantPair;
  const q = (sql: string, values: unknown[] = []) => fixtureOwnerPool().query(sql, values);
  const search = async (user: FixtureUser, query: string) => {
    const started = Date.now();
    const found = await withTenant(user.context, (tx) => searchInboxRecords(tx, user.context as RecordSearchContext, query));
    console.info(`record search "${query}": ${Date.now() - started} ms`);
    return found;
  };

  beforeAll(async () => {
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    pair = await createTenantPair({ label: 'manynotes' });
    const { accountId, users, whatsappConfigId } = pair.a;
    await q(`INSERT INTO contacts(account_id,user_id,phone,name) SELECT $1,$2,'+9170'||lpad(i::text,8,'0'),'Customer '||i FROM generate_series(1,$3::int) i`, [accountId, users.owner.userId, CHATS]);
    // All given to the admin: a restricted agent sees none of them, so the search reads every match.
    await q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id,last_message_at)
      SELECT account_id,user_id,id,$2,$3,now() FROM contacts WHERE account_id=$1 AND name LIKE 'Customer %'`, [accountId, whatsappConfigId, users.admin.userId]);
    const text = `'Called about order '||i||'. '||repeat('Wants a new time for the delivery. ',6)||CASE WHEN i=7 THEN 'needleword' ELSE '' END`;
    await q(`INSERT INTO conversation_notes(account_id,conversation_id,author_id,body,created_at)
      SELECT $1,c.id,$2,${text},now()-i*interval '1 minute' FROM generate_series(1,$3::int) i
      JOIN (SELECT id,row_number() OVER () AS n FROM conversations WHERE account_id=$1 AND assigned_agent_id=$2) c ON c.n=1+i%${CHATS}`, [accountId, users.admin.userId, NOTES]);
    await q(`INSERT INTO contact_notes(account_id,contact_id,user_id,note_text,created_at)
      SELECT $1,c.id,$2,${text},now()-i*interval '1 minute' FROM generate_series(1,$3::int) i
      JOIN (SELECT id,row_number() OVER () AS n FROM contacts WHERE account_id=$1 AND name LIKE 'Customer %') c ON c.n=1+i%${CHATS}`, [accountId, users.admin.userId, NOTES]);
    await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
      ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'`, [accountId]);
    await q('ANALYZE contacts, conversations, conversation_notes, contact_notes');
  }, 240_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 120_000);

  it('finds a rare word, a word in every note, and nothing for an agent who sees no chat, in time', async () => {
    const { admin, agent } = pair.a.users;
    expect((await search(admin, 'needleword')).notes.map((note) => note.kind).sort()).toEqual(['chat', 'contact']);
    expect((await search(admin, 'delivery')).notes).toHaveLength(5);
    expect((await search(admin, 'customer')).people).toHaveLength(5);
    // A phrase in every note, one whose words are in every note but not next to each other, and digits with masked numbers.
    for (const query of ['delivery', 'the delivery', 'new delivery']) expect((await search(agent, query)).notes, query).toEqual([]);
    await q('UPDATE account_memberships SET mask_phone_numbers=TRUE WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, agent.userId]);
    for (const query of ['1', 'order 1']) expect((await search(agent, query)).notes, query).toEqual([]);
  });
});
