// v3.0-b: the extra chat list filters (last message dates, campaign, custom field, who replied last, the
// Blocked view) on a real PostgreSQL with the constrained app role. Two workspaces, and in A an agent who
// sees only their own chats: no filter may show, count, or bulk-change a chat that agent cannot see.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { buildQuery } from '@/lib/data/builder';
import { executeQuery } from '@/lib/repositories/crm';
import { bulkConversationAction } from './bulk-actions';
import { listInboxConversations, matchInboxConversations, matchingConversationIds } from './conversation-list';
import { parseListQuery } from './inbox-filters';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), otherA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
type Actor = Required<Omit<TenantContext, 'clientIp'>>;
const asOwner: Actor = { accountId: A, userId: ownerA, role: 'owner' };
const asAgent: Actor = { accountId: A, userId: agentA, role: 'agent' };
const asViewer: Actor = { accountId: A, userId: viewerA, role: 'viewer' };
const seed = String(Date.now()).slice(-7);
let db: pg.Client, serial = 0;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

/** WhatsApp numbers X and Y of A, and B's one; a custom field and a tag in each workspace. */
const number = { X: '', Y: '', B: '' };
const field: Record<string, string> = {};
const tag: Record<string, string> = {};

interface Chat { id: string; contact: string }
interface ChatOptions { account?: string; assigned?: string | null; number?: string; contact?: string; status?: string; at?: string | null; blocked?: boolean }
async function chat({ account = A, assigned = null, number: line, contact, status = 'open', at, blocked = false }: ChatOptions = {}): Promise<Chat> {
  const user = account === A ? ownerA : ownerB;
  const contactId = contact ?? (await q(
    'INSERT INTO contacts(account_id,user_id,phone,name,blocked_at) VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now() END) RETURNING id::text',
    [account, user, `919${seed}${String(++serial).padStart(4, '0')}`, `Filter ${serial}`, blocked]))[0].id;
  const id = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status,assigned_agent_id)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id::text`, [account, user, contactId, line ?? (account === A ? number.X : number.B), status, assigned]))[0].id;
  await q('UPDATE conversations SET last_message_at=$2::timestamptz WHERE id=$1', [id, at === undefined ? new Date().toISOString() : at]);
  return { id, contact: contactId };
}
/** One stored message, `minutesAgo` old. */
const message = (account: string, conversation: string, sender: 'customer' | 'agent', minutesAgo: number, over: { type?: string; status?: string } = {}) =>
  q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at)
    VALUES($1,$2,$3,$4,'test',$5,now() - $6 * interval '1 minute')`,
  [account, conversation, sender, over.type ?? 'text', over.status ?? 'delivered', minutesAgo]);
async function campaign(account = A, line: string | null = null): Promise<string> {
  return (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,whatsapp_config_id) VALUES($1,$2,'Campaign','offer','sent',$3) RETURNING id::text`,
    [account, account === A ? ownerA : ownerB, line]))[0].id;
}
const recipient = (account: string, broadcast: string, contact: string, sent = true) =>
  q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at) VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now() END)",
    [account, broadcast, contact, sent ? 'sent' : 'pending', sent]);
const customValue = (account: string, contact: string, value: string | null) =>
  q('INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)', [account, contact, field[account], value]);
const settings = (over: { timezone?: string; visibility?: string }) => q(`INSERT INTO workspace_inbox_settings(account_id,timezone,agent_visibility) VALUES($1,$2,$3)
  ON CONFLICT(account_id) DO UPDATE SET timezone=EXCLUDED.timezone, agent_visibility=EXCLUDED.agent_visibility`,
[A, over.timezone ?? 'Asia/Kolkata', over.visibility ?? 'assigned_or_team']);

/** The query a browser's URL gives while the switch is on. */
const parse = (params: Record<string, string>) => parseListQuery(new URLSearchParams(params), { filtersV2: true });
const list = (params: Record<string, string>, actor: Actor = asOwner) => listInboxConversations(actor, parse(params), { limit: 100 });
const ids = async (params: Record<string, string>, actor: Actor = asOwner) => (await list(params, actor)).conversations.map((row) => row.id).sort();
const sorted = (...chats: Chat[]) => chats.map((c) => c.id).sort();

describe.skipIf(!ownerUrl || !appUrl)('chat list filters v2 on PostgreSQL (v3.0-b)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    for (const id of [ownerA, agentA, otherA, viewerA, ownerB])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Filters','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Filters A',$2),($3,'Filters B',$4)", [A, ownerA, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')`, [A, ownerA, agentA, otherA, viewerA, B, ownerB]);
    for (const [key, account, user] of [['X', A, ownerA], ['Y', A, ownerA], ['B', B, ownerB]] as const)
      number[key] = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id)
        VALUES($1,$2,$3,'test-only','connected',$4,$5) RETURNING id::text`, [account, user, `73${seed}${++serial}`, `Line ${key}`, `74${seed}${serial}`]))[0].id;
    for (const [account, user] of [[A, ownerA], [B, ownerB]]) {
      field[account] = (await q("INSERT INTO custom_fields(account_id,user_id,field_name) VALUES($1,$2,'City') RETURNING id::text", [account, user]))[0].id;
      tag[account] = (await q("INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,'VIP','#ef4444') RETURNING id::text", [account, user]))[0].id;
    }
  });
  beforeEach(async () => {
    vi.stubEnv('INBOX_FILTERS_V2_ENABLED', 'true');
    await q('DELETE FROM broadcasts WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM conversations WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM contacts WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await settings({});
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, otherA, viewerA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it.each(['Asia/Kolkata', 'America/Los_Angeles'])('last message dates: whole days in the workspace zone, both ends included (%s)', async (zone) => {
    await settings({ timezone: zone });
    const at = async (local: string) => (await q('SELECT ($1::timestamp AT TIME ZONE $2) AS at', [local, zone]))[0].at.toISOString() as string;
    const before = await chat({ at: await at('2026-06-09 23:30') });
    const early = await chat({ at: await at('2026-06-10 00:30') });
    const late = await chat({ at: await at('2026-06-11 23:30') });
    const after = await chat({ at: await at('2026-06-12 00:30') });
    const never = await chat({ at: null });
    expect(await ids({ lm_from: '2026-06-10', lm_to: '2026-06-11' })).toEqual(sorted(early, late));
    expect(await ids({ lm_from: '2026-06-10' })).toEqual(sorted(early, late, after));
    expect(await ids({ lm_to: '2026-06-11' })).toEqual(sorted(before, early, late));
    expect(await ids({})).toEqual(sorted(before, early, late, after, never));
  });

  it('campaign: only people the campaign was sent to, in the chat of the number it was sent from', async () => {
    const onX = await campaign(A, number.X), anyNumber = await campaign(A, null), inB = await campaign(B, number.B);
    const got = await chat(), pending = await chat(), other = await chat(), none = await chat();
    const gotOnY = await chat({ contact: got.contact, number: number.Y });
    await recipient(A, onX, got.contact);
    await recipient(A, onX, pending.contact, false);
    await recipient(A, anyNumber, other.contact);
    const theirs = await chat({ account: B });
    await recipient(B, inB, theirs.contact);
    expect(await ids({ campaign: 'any' })).toEqual(sorted(got, other));
    expect(await ids({ campaign: onX })).toEqual(sorted(got));
    expect(await ids({ campaign: anyNumber })).toEqual(sorted(other));
    expect(await ids({ campaign: inB })).toEqual([]);
    expect(await ids({ campaign: randomUUID() })).toEqual([]);
    expect(await ids({})).toEqual(sorted(got, pending, other, none, gotOnY));
  });

  it('campaign on Instagram: only the chat it was sent in, when one contact has two', async () => {
    const account = async (n: string) => (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id)
      VALUES($1,$2,$3,'enc-test-token',$4) RETURNING id::text`, [A, `${n}${seed}`, `ig_${n}_${seed}`, ownerA]))[0].id as string;
    const sentIn = await chat();
    const onInstagram = async (contact: string, ig: string) => (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id,last_message_at)
      VALUES($1,$2,$3,'instagram',$4,now()) RETURNING id::text`, [A, ownerA, contact, ig]))[0].id as string;
    const first = await onInstagram(sentIn.contact, await account('61')), second = await onInstagram(sentIn.contact, await account('62'));
    const sent = (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,channel,message_text) VALUES($1,$2,'IG','','sent','instagram','Hi') RETURNING id::text`, [A, ownerA]))[0].id;
    await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,conversation_id) VALUES($1,$2,$3,'sent',now(),$4)", [A, sent, sentIn.contact, first]);
    expect(await ids({ campaign: sent })).toEqual([first]);
    expect(await ids({ campaign: 'any' })).toEqual([first]);
    expect(await ids({})).toEqual([sentIn.id, first, second].sort());
  });

  it('an agent\'s and a viewer\'s browser may read the campaign and field names the picker lists, never another workspace\'s', async () => {
    const mine = await campaign(A);
    await campaign(B);
    for (const actor of [asAgent, asViewer]) {
      // The picker's own reads (useListFilterChoices), through the browser's gateway.
      const from = (resource: string) => buildQuery<{ id: string }[]>(resource, (spec) => executeQuery(spec, actor, true));
      const campaigns = await from('broadcasts').select('id,name').order('created_at', { ascending: false }).limit(100);
      expect(campaigns.error).toBeNull();
      expect(campaigns.data?.map((row) => row.id)).toEqual([mine]);
      const fields = await from('custom_fields').select('id,field_name').order('field_name');
      expect(fields.data?.map((row) => row.id)).toEqual([field[A]]);
    }
  });

  it('custom field: is (case and outer spaces ignored), contains (literal text), has a value', async () => {
    const pune = await chat(), percent = await chat(), plain = await chat(), blank = await chat(), empty = await chat(), none = await chat();
    await customValue(A, pune.contact, '  PUNE ');
    await customValue(A, percent.contact, '100%_off');
    await customValue(A, plain.contact, '100 xoff');
    await customValue(A, blank.contact, '   ');
    await customValue(A, empty.contact, null);
    const cf = field[A];
    expect(await ids({ cf, cf_v: 'pune' })).toEqual(sorted(pune));
    expect(await ids({ cf, cf_v: 'pun' })).toEqual([]);
    expect(await ids({ cf, cf_op: 'contains', cf_v: 'pun' })).toEqual(sorted(pune));
    expect(await ids({ cf, cf_op: 'contains', cf_v: '100' })).toEqual(sorted(percent, plain));
    expect(await ids({ cf, cf_op: 'contains', cf_v: '%_' })).toEqual(sorted(percent));
    expect(await ids({ cf, cf_op: 'set' })).toEqual(sorted(pune, percent, plain));
    expect(await ids({ cf: field[B], cf_op: 'set' })).toEqual([]);
    expect(await ids({})).toHaveLength(6);
    expect(await ids({})).toContain(none.id);
  });

  it('who replied last: a template or a failed message is not a team reply', async () => {
    const customer = await chat(), team = await chat(), template = await chat(), failed = await chat(), silent = await chat(), onlyTeam = await chat();
    await message(A, customer.id, 'agent', 20); await message(A, customer.id, 'customer', 10);
    await message(A, team.id, 'customer', 20); await message(A, team.id, 'agent', 10);
    await message(A, template.id, 'customer', 20); await message(A, template.id, 'agent', 10, { type: 'template' });
    await message(A, failed.id, 'customer', 20); await message(A, failed.id, 'agent', 10, { status: 'failed' });
    await message(A, onlyTeam.id, 'agent', 10);
    expect(await ids({ last_by: 'customer' })).toEqual(sorted(customer, template, failed));
    expect(await ids({ last_by: 'team' })).toEqual(sorted(team, onlyTeam));
    expect(await ids({})).toContain(silent.id);
  });

  it('Blocked view: chats of blocked contacts, which stay in the other views', async () => {
    const blocked = await chat({ blocked: true }), normal = await chat();
    await chat({ account: B, blocked: true });
    expect(await ids({ filter: 'blocked' })).toEqual(sorted(blocked));
    expect(await ids({})).toEqual(sorted(blocked, normal));
  });

  it('no filter shows, counts or bulk-matches a chat the member cannot see, or another workspace\'s', async () => {
    const wide = await campaign(A), inB = await campaign(B);
    /** One chat that matches exactly the filter named, and no other. */
    const make = async (kind: string, options: ChatOptions): Promise<Chat> => {
      const account = options.account ?? A;
      const c = await chat({ ...options, blocked: kind === 'blocked', ...(kind === 'date' ? { at: '2026-06-10T06:00:00Z' } : {}) });
      if (kind === 'campaign') await recipient(account, account === A ? wide : inB, c.contact);
      if (kind === 'field') await customValue(account, c.contact, 'Pune');
      if (kind === 'customer' || kind === 'team') await message(account, c.id, kind === 'team' ? 'agent' : 'customer', 5);
      return c;
    };
    const made = new Map<string, { seen: Chat; hidden: Chat }>();
    for (const kind of ['date', 'campaign', 'field', 'customer', 'team', 'blocked']) {
      made.set(kind, { seen: await make(kind, { assigned: agentA }), hidden: await make(kind, { assigned: otherA }) });
      await make(kind, { account: B });
    }
    const cases: [string, Record<string, string>][] = [
      ['date', { lm_from: '2026-06-10', lm_to: '2026-06-10' }],
      ['campaign', { campaign: 'any' }],
      ['campaign', { campaign: wide }],
      ['field', { cf: field[A], cf_v: 'pune' }],
      ['field', { cf: field[A], cf_op: 'contains', cf_v: 'un' }],
      ['field', { cf: field[A], cf_op: 'set' }],
      ['customer', { last_by: 'customer' }],
      ['team', { last_by: 'team' }],
      ['blocked', { filter: 'blocked' }],
    ];
    for (const [kind, params] of cases) {
      const { seen, hidden } = made.get(kind)!;
      const label = JSON.stringify(params);
      const mine = await list(params, asAgent);
      expect(mine.conversations.map((row) => row.id), label).toEqual([seen.id]);
      expect(mine.counts?.total, label).toBe(1);
      const matched = await matchInboxConversations(asAgent, parse(params), { ids: [hidden.id, seen.id] });
      expect(matched.conversations.map((row) => row.id), label).toEqual([seen.id]);
      expect(matched.removedIds, label).toEqual([hidden.id]);
      expect(await withTenant(asAgent, (tx) => matchingConversationIds(tx, asAgent, parse(params), 5000)), label).toEqual([seen.id]);
      // The viewer has no chats of their own; the owner sees both, never B's.
      expect(await ids(params, asViewer), label).toEqual([]);
      const all = await list(params);
      expect(all.conversations.map((row) => row.id).sort(), label).toEqual(sorted(seen, hidden));
      expect(all.counts?.total, label).toBe(2);
    }
  });

  it('combined with a tag and a view, every condition must hold', async () => {
    const sent = await campaign(A);
    const at = '2026-06-10T06:00:00Z';
    const make = async (skip: string) => {
      const c = await chat({ at: skip === 'date' ? '2026-07-10T06:00:00Z' : at, status: skip === 'open' ? 'closed' : 'open' });
      if (skip !== 'campaign') await recipient(A, sent, c.contact);
      if (skip !== 'field') await customValue(A, c.contact, 'Pune');
      if (skip !== 'last') await message(A, c.id, 'customer', 5);
      if (skip !== 'tag') await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [A, c.contact, tag[A]]);
      await q('UPDATE conversations SET last_message_at=$2 WHERE id=$1', [c.id, skip === 'date' ? '2026-07-10T06:00:00Z' : at]);
      return c;
    };
    const match = await make('nothing');
    for (const skip of ['date', 'open', 'campaign', 'field', 'last', 'tag']) await make(skip);
    const page = await list({ filter: 'open', lm_from: '2026-06-10', lm_to: '2026-06-10', campaign: sent, cf: field[A], cf_v: 'Pune', last_by: 'customer', tags: tag[A] });
    expect(page.conversations.map((row) => row.id)).toEqual([match.id]);
    expect(page.counts?.total).toBe(1);
  });

  it('bulk "all matching" changes only the visible matches, and is refused while the switch is off', async () => {
    const seen = await chat({ assigned: agentA }), hidden = await chat({ assigned: otherA }), unmatched = await chat({ assigned: agentA });
    await customValue(A, seen.contact, 'Pune');
    await customValue(A, hidden.contact, 'Pune');
    const status = async () => Object.fromEntries((await q('SELECT id::text, status FROM conversations WHERE account_id=$1', [A])).map((r) => [r.id, r.status]));
    const input = { action: { type: 'resolve' }, target: { query: new URLSearchParams({ cf: field[A], cf_v: 'pune' }).toString() } };
    vi.stubEnv('INBOX_FILTERS_V2_ENABLED', '');
    await expect(bulkConversationAction(asAgent, input)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(bulkConversationAction(asAgent, { ...input, target: { query: 'filter=blocked' } })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await status()).toEqual({ [seen.id]: 'open', [hidden.id]: 'open', [unmatched.id]: 'open' });
    vi.stubEnv('INBOX_FILTERS_V2_ENABLED', 'true');
    expect(await bulkConversationAction(asAgent, input)).toMatchObject({ matched: 1, changed: 1 });
    expect(await status()).toEqual({ [seen.id]: 'closed', [hidden.id]: 'open', [unmatched.id]: 'open' });
  });

  it('switch off: the new parameters are ignored, Blocked is empty and no new key is sent', async () => {
    const blocked = await chat({ blocked: true }), normal = await chat({ at: '2026-06-10T06:00:00Z' });
    const on = await list({});
    expect(on.features).toMatchObject({ filters_v2: true });
    vi.stubEnv('INBOX_FILTERS_V2_ENABLED', '');
    const offParse = (params: Record<string, string>) => parseListQuery(new URLSearchParams(params));
    for (const params of [{ lm_from: '2026-06-10', lm_to: '2026-06-10' }, { campaign: 'any' }, { cf: field[A], cf_op: 'set' }, { last_by: 'team' }] as Record<string, string>[])
      expect((await listInboxConversations(asOwner, offParse(params))).conversations.map((row) => row.id).sort()).toEqual(sorted(blocked, normal));
    expect((await listInboxConversations(asOwner, offParse({ filter: 'blocked' }))).conversations).toEqual([]);
    const off = await listInboxConversations(asOwner, offParse({}), { limit: 100 });
    expect(off.features ?? {}).not.toHaveProperty('filters_v2');
    expect({ ...off, features: null }).toEqual({ ...on, features: null });
  });

  it('pages a date range over tied times with no gaps or repeats', async () => {
    const made: Chat[] = [];
    for (let i = 0; i < 11; i += 1) made.push(await chat({ at: i < 7 ? '2026-06-10T06:00:00Z' : `2026-06-10T0${i - 6}:00:00Z` }));
    await chat({ at: '2026-06-12T06:00:00Z' });
    await chat({ at: null });
    const query = parse({ lm_from: '2026-06-10', lm_to: '2026-06-10' });
    const found: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof listInboxConversations>> = await listInboxConversations(asOwner, query, { cursor, limit: 3 });
      found.push(...page.conversations.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor && found.length < 50);
    expect(new Set(found).size).toBe(found.length);
    expect(found.sort()).toEqual(sorted(...made));
  });
});
