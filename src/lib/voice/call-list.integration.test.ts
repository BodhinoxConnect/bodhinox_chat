// ca1-e: AI calls in the Calls list on PostgreSQL as the app role: who sees which call, tenancy, one order over two tables,
// paging, the Missed tab, the filters, the confirmation, masking and what is never returned. ca2-e: the same rules for the
// calls of one chat, the contact timeline and the numbers of the last 30 days.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountRole } from '@/lib/auth/roles';
import { parseCallFilter } from '@/lib/calls/call-list';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { contactTimeline } from '@/lib/events/timeline';
import { listAllCalls, type AnyCallListItem, type VoiceCallListItem } from './call-list';
import { voiceStats } from './stats';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), scopedA = randomUUID(), maskedA = randomUUID(), viewerA = randomUUID(), mateA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, scopedA, maskedA, viewerA, mateA, ownerB];
const seed = String(Date.now()).slice(-8);
const as = (userId: string, role: AccountRole = 'agent', accountId = A) => ({ accountId, userId, role });
const owner = as(ownerA, 'owner'), admin = as(adminA, 'admin'), agent = as(agentA), scoped = as(scopedA), masked = as(maskedA), viewer = as(viewerA, 'viewer');
const otherOwner = as(ownerB, 'owner', B);
const BASE = Date.now() - 60 * 60_000;
const at = (minutesBefore: number) => new Date(BASE - minutesBefore * 60_000);

let db: pg.Client;
let main: string, second: string, numberB: string, line: string, otherLine: string, aiAgent: string;
let seq = 0;
const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];

interface Chat { contact: string; conversation: string }
async function chat(options: { number?: string; assignee?: string; account?: string; phone?: string } = {}): Promise<Chat> {
  const account = options.account ?? A, user = account === A ? ownerA : ownerB;
  const contact = (await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [account, user, options.phone ?? `+9177${String(++seq).padStart(3, '0')}${seed.slice(-5)}`, `Caller ${seq}`])).id as string;
  const conversation = (await one('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [account, user, contact, options.number ?? (account === A ? main : numberB), options.assignee ?? null])).id as string;
  return { contact, conversation };
}

interface Seed {
  minutes?: number; startedAt?: Date | string; status?: 'completed' | 'missed' | 'failed' | 'unknown' | 'in_progress' | 'ringing';
  answered?: boolean; talk?: number | null; channel?: 'pstn' | 'whatsapp' | 'web_test'; confirmed?: boolean; startedBy?: string;
  phone?: string; line?: string; agent?: string; account?: string; whatsappCall?: string; reason?: string;
}
/** An incoming AI call, `minutes` before BASE, one minute long; answered when it was completed. Confirmed unless told otherwise. */
async function ai(target: Partial<Chat> | null, o: Seed = {}): Promise<string> {
  const status = o.status ?? 'completed';
  const answered = o.answered ?? ['completed', 'in_progress'].includes(status);
  return (await one(`INSERT INTO voice_calls(account_id,channel,direction,status,contact_id,conversation_id,livekit_call_id,provider_call_id,engine,max_call_seconds,
      started_at,answered_at,ended_at,duration_seconds,provider_confirmed_at,started_by,remote_phone,line_id,agent_id,whatsapp_call_id,end_reason)
    VALUES($1,$2,'inbound',$3,$4,$5,$6,$7,'secret_engine',300,$8::timestamptz,CASE WHEN $9 THEN $8::timestamptz + interval '10 seconds' END,
      CASE WHEN $10 THEN $8::timestamptz + interval '70 seconds' END,$11::int,CASE WHEN $12 THEN now() END,$13,$14,$15,$16,$17,$18) RETURNING id`,
  [o.account ?? A, o.channel ?? 'pstn', status, target?.contact ?? null, target?.conversation ?? null, `SCL_${randomUUID()}`, `prov_${randomUUID()}`,
    o.startedAt ?? at(o.minutes ?? 0), answered, !['ringing', 'in_progress'].includes(status), o.talk ?? null, (o.confirmed ?? true) && (o.channel ?? 'pstn') === 'pstn',
    o.startedBy ?? null, o.phone ?? null, o.line ?? null, o.agent ?? null, o.whatsappCall ?? null, o.reason ?? null])).id as string;
}
async function wa(target: Chat | null, o: { minutes?: number; startedAt?: Date | string; answered?: boolean; direction?: string } = {}): Promise<string> {
  return (await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,started_at,accepted_at,ended_at,last_event_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,CASE WHEN $9 THEN $8::timestamptz END,$8::timestamptz + interval '1 minute',$8::timestamptz) RETURNING id`,
  [A, main, `wacid.ca1e.${seed}.${++seq}`, o.direction ?? 'inbound', o.answered ? 'completed' : 'missed', target?.contact ?? null, target?.conversation ?? null,
    o.startedAt ?? at(o.minutes ?? 0), o.answered ?? false])).id as string;
}

type Member = ReturnType<typeof as>;
const page = (ctx: Member, query = '', whatsapp = true) => listAllCalls(ctx, parseCallFilter(new URLSearchParams(`include=voice&${query}`)), { whatsapp });
const list = async (ctx: Member, query = '') => (await page(ctx, query)).calls;
const ids = (calls: AnyCallListItem[]) => calls.map((c) => c.id);
const voiceOf = async (ctx: Member, id: string) => (await list(ctx)).find((c) => c.id === id) as VoiceCallListItem;
async function pagesOf(ctx: Member, query: string): Promise<AnyCallListItem[]> {
  const out: AnyCallListItem[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 60; i++) {
    const next = await page(ctx, `${query}${cursor ? `&cursor=${cursor}` : ''}`);
    out.push(...next.calls);
    cursor = next.next_cursor;
    if (!cursor) return out;
  }
  throw new Error('paging did not end');
}
const readTo = (time: Date | null) => getWorkerPrisma().$executeRaw`INSERT INTO voice_provider_checks(provider, read_to) VALUES('plivo', ${time}::timestamptz)
  ON CONFLICT (provider) DO UPDATE SET read_to = EXCLUDED.read_to`;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI calls in the Calls list on PostgreSQL (ca1-e)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Voice test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Voice A',$2),($3,'Voice B',$4)", [A, ownerA, B, ownerB]);
    await db.query(`INSERT INTO account_memberships(account_id,user_id,role,mask_phone_numbers) VALUES ($1,$2,'owner',false),($1,$3,'admin',false),($1,$4,'agent',false),
      ($1,$5,'agent',false),($1,$6,'agent',true),($1,$7,'viewer',false),($1,$8,'agent',false),($9,$10,'owner',false)`,
    [A, ownerA, adminA, agentA, scopedA, maskedA, viewerA, mateA, B, ownerB]);
    await db.query("INSERT INTO profiles(user_id,account_id,full_name,email,account_role) VALUES($1,$2,'Olu Agent',$3,'agent') ON CONFLICT DO NOTHING", [agentA, A, `${agentA}@example.invalid`]);
    const number = async (account: string, user: string) => (await one(
      "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected') RETURNING id", [account, user, `7${++seq}${seed}`])).id as string;
    main = await number(A, ownerA);
    second = await number(A, ownerA);
    numberB = await number(B, ownerB);
    await db.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, scopedA]);
    await db.query('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, scopedA, second]);
    const newLine = async (label: string) => (await one("INSERT INTO voice_lines(account_id,label,phone_number,sip_trunk_id,status) VALUES($1,$2,$3,$4,'active') RETURNING id",
      [A, label, `9180${String(++seq).padStart(3, '0')}${seed.slice(-5)}`, `ST_hidden_${seed}_${seq}`])).id as string;
    line = await newLine('Front desk');
    otherLine = await newLine('Clinic');
    aiAgent = (await one("INSERT INTO ai_agents(account_id,name,instructions,enabled) VALUES($1,'Asha','x',true) RETURNING id", [A])).id;
  });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });
  afterEach(async () => {
    for (const table of ['voice_calls', 'voice_call_recordings', 'whatsapp_calls', 'contacts', 'workspace_inbox_settings', 'role_permission_restrictions'])
      await db.query(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
    await readTo(null);
  });

  it('shapes a call and never returns a provider id, a LiveKit id, the engine, the trunk or the raw reason', async () => {
    const c = await chat();
    const id = await ai(c, { line, agent: aiAgent, talk: 42, reason: 'sarvam_exploded' });
    await db.query("INSERT INTO voice_call_recordings(account_id,call_id,status,mime_type,byte_size,ready_at,upload_expires_at) VALUES($1,$2,'ready','audio/ogg',5,now(),now())", [A, id]);
    const test = await ai(null, { minutes: 1, channel: 'web_test', startedBy: agentA, talk: null });
    const { calls, next_cursor } = await page(owner);
    expect(next_cursor).toBeNull();
    expect(calls).toMatchObject([
      { kind: 'voice', id, channel: 'pstn', status: 'completed', duration_seconds: 42, returned: null, contact: { id: c.contact }, line: { id: line, label: 'Front desk' },
        agent: { id: aiAgent, name: 'Asha' }, confirmation: 'confirmed', started_by: null, recording: 'ready' },
      { kind: 'voice', id: test, channel: 'web_test', duration_seconds: 60, contact: null, confirmation: 'not_needed', started_by: { id: agentA, name: 'Olu Agent' }, recording: 'none' },
    ]);
    expect(JSON.stringify(calls)).not.toMatch(/SCL_|prov_|secret_engine|ST_hidden|sarvam/);
  });

  it('shows a member exactly the calls of the conversations they see; one without a conversation to admins, a test also to its starter', async () => {
    const onMain = await chat(), onSecond = await chat({ number: second }), mates = await chat({ assignee: mateA }), mine = await chat({ assignee: agentA });
    const all = {
      main: await ai(onMain, { minutes: 7 }), second: await ai(onSecond, { minutes: 6 }), mates: await ai(mates, { minutes: 5 }), mine: await ai(mine, { minutes: 4 }),
      nobody: await ai(null, { minutes: 3, phone: '919000012345' }), myTest: await ai(null, { minutes: 2, channel: 'web_test', startedBy: agentA }),
      matesTest: await ai(null, { minutes: 1, channel: 'web_test', startedBy: mateA }),
      // Named as the starter of a phone call: still not theirs.
      phone: await ai(null, { minutes: 0, startedBy: agentA }),
    };
    const every = [all.phone, all.matesTest, all.myTest, all.nobody, all.mine, all.mates, all.second, all.main];
    for (const member of [owner, admin]) expect(ids(await list(member))).toEqual(every);
    expect(ids(await list(agent))).toEqual([all.myTest, all.mine, all.mates, all.second, all.main]);
    expect(ids(await list(scoped))).toEqual([all.second]);
    await db.query("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [A]);
    expect(ids(await list(agent))).toEqual([all.myTest, all.mine, all.second, all.main]);
    expect(ids(await list(admin))).toEqual(every);
  });

  it('gives a member without voice.use the WhatsApp calls and no error', async () => {
    const c = await chat();
    const whatsapp = await wa(c, { minutes: 1 }), voice = await ai(c);
    expect(ids(await list(agent))).toEqual([voice, whatsapp]);
    expect(ids(await list(viewer))).toEqual([whatsapp]);
    expect(await list(viewer, 'source=voice')).toEqual([]);
    await db.query("INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'agent','voice.use',$2)", [A, ownerA]);
    expect(ids(await list(agent))).toEqual([whatsapp]);
    expect(ids(await list(owner))).toEqual([voice, whatsapp]);
  });

  it("keeps each workspace's calls to itself, also when another workspace's ids are named", async () => {
    const a = await chat(), b = await chat({ account: B });
    const inA = await ai(a, { line }), inB = await ai(b, { account: B });
    expect(ids(await list(owner))).toEqual([inA]);
    expect(ids(await list(otherOwner))).toEqual([inB]);
    expect(await list(owner, `contact_id=${b.contact}`)).toEqual([]);
    expect(await list(otherOwner, `line_id=${line}`)).toEqual([]);
  });

  it('merges both tables in one order and pages with no gap or repeat, also at the same microsecond', async () => {
    const c = await chat();
    const instant = '2027-01-01T10:00:00.000500Z';
    for (let i = 0; i < 4; i++) { await wa(c, { startedAt: instant }); await ai(c, { startedAt: instant }); }
    for (let i = 1; i < 4; i++) { await ai(c, { startedAt: `2027-01-01T10:00:00.000${i}00Z` }); await wa(c, { startedAt: `2027-01-01T10:00:00.000${i}50Z` }); }
    const whole = ids(await list(owner));
    expect(new Set(whole).size).toBe(14);
    for (const limit of [1, 2, 3, 7]) expect(ids(await pagesOf(owner, `limit=${limit}`)), String(limit)).toEqual(whole);
    const { rows } = await db.query(`SELECT id::text FROM (SELECT id, started_at FROM voice_calls WHERE account_id=$1 UNION ALL SELECT id, started_at FROM whatsapp_calls WHERE account_id=$1) x
      ORDER BY started_at DESC, id DESC`, [A]);
    expect(whole).toEqual(rows.map((r) => r.id));
  });

  it('counts as missed what somebody should call back, and nothing else', async () => {
    const c = await chat();
    const missed = await ai(c, { minutes: 1, status: 'missed' }), broke = await ai(c, { minutes: 2, status: 'failed', answered: false });
    await ai(c, { minutes: 3, status: 'failed', answered: true });
    await ai(c, { minutes: 4, status: 'unknown', answered: false });
    await ai(null, { minutes: 5, status: 'missed', channel: 'web_test', startedBy: ownerA });
    expect((await list(owner, 'tab=missed')).map((r) => [r.id, r.returned])).toEqual([[missed, false], [broke, false]]);
  });

  it('calls a missed AI call returned after a later WhatsApp call back or a later answered, trusted AI call', async () => {
    const expected: [string, boolean][] = [];
    const later: [boolean, (c: Chat) => Promise<string>][] = [
      [true, (c) => wa(c, { minutes: 5, direction: 'outbound' })],
      [true, (c) => wa(c, { minutes: 5, answered: true })],
      [true, (c) => ai(c, { minutes: 5 })],
      // Not answered, not confirmed (anyone could claim it), a browser test, and one before the missed call.
      [false, (c) => ai(c, { minutes: 5, status: 'unknown', answered: false })],
      [false, (c) => ai(c, { minutes: 5, confirmed: false })],
      [false, (c) => ai(c, { minutes: 5, channel: 'web_test', startedBy: ownerA })],
      [false, (c) => ai(c, { minutes: 50 })],
    ];
    for (const [returned, make] of later) {
      const c = await chat();
      expected.push([await ai(c, { minutes: 30, status: 'missed' }), returned]);
      await make(c);
    }
    // Nobody to match on: never returned.
    expected.push([await ai(null, { minutes: 30, status: 'missed', phone: '919000012345' }), false]);
    const found = new Map((await pagesOf(owner, 'tab=missed&source=voice')).map((r) => [r.id, r.returned]));
    expect([...found].sort()).toEqual(expected.sort());
  });

  it('pages the Missed tab with every unreturned call of both kinds before any returned one', async () => {
    const open: string[] = [], returned: string[] = [];
    for (let i = 0; i < 8; i++) {
      const c = await chat();
      const id = i % 2 ? await ai(c, { minutes: 10 + i, status: 'missed' }) : await wa(c, { minutes: 10 + i });
      if (i % 4 < 2) open.push(id);
      else { returned.push(id); await wa(c, { minutes: 1, direction: 'outbound' }); }
    }
    for (const limit of [1, 3, 30]) expect(ids(await pagesOf(owner, `tab=missed&limit=${limit}`)), String(limit)).toEqual([...open, ...returned]);
    // Only returned AI calls are left: the first page is empty and still leads to them.
    await db.query('DELETE FROM voice_calls WHERE id=ANY($1::uuid[])', [open]);
    expect(await page(owner, 'tab=missed&source=voice')).toMatchObject({ calls: [], next_cursor: expect.any(String) });
    expect(await pagesOf(owner, 'tab=missed&source=voice')).toHaveLength(2);
  });

  it('shows one kind when asked, when a filter fits one kind only, or while WhatsApp calling is off', async () => {
    const c = await chat();
    const whatsapp = await wa(c, { minutes: 3 }), voice = await ai(c, { minutes: 2, line }), elsewhere = await ai(c, { minutes: 1, line: otherLine });
    // Also a WhatsApp call (ca6-b): one line, from the WhatsApp table.
    await ai(c, { channel: 'whatsapp', whatsappCall: whatsapp });
    const expected: Record<string, string[]> = {
      '': [elsewhere, voice, whatsapp], 'source=all': [elsewhere, voice, whatsapp], 'source=whatsapp': [whatsapp], 'source=voice': [elsewhere, voice], [`line_id=${line}`]: [voice],
      [`number_id=${main}`]: [whatsapp], [`agent_id=${ownerA}`]: [], [`conversation_id=${c.conversation}`]: [elsewhere, voice, whatsapp], [`contact_id=${c.contact}`]: [elsewhere, voice, whatsapp],
      'tab=outgoing': [], 'tab=incoming': [elsewhere, voice, whatsapp], [`to=${at(2).toISOString()}`]: [whatsapp], [`from=${at(2).toISOString()}`]: [elsewhere, voice],
    };
    for (const [query, wanted] of Object.entries(expected)) expect(ids(await list(owner, query)), query).toEqual(wanted);
    expect(ids((await page(owner, '', false)).calls)).toEqual([elsewhere, voice]);
  });

  it("leaves an unconfirmed phone call out of a contact's own calls, though the list shows it", async () => {
    const c = await chat();
    const forged = await ai(c, { minutes: 1, confirmed: false }), real = await ai(c, { minutes: 2 });
    expect(ids(await list(owner))).toEqual([forged, real]);
    expect(ids(await list(owner, `contact_id=${c.contact}`))).toEqual([real]);
  });

  it("gives a chat its own calls and its contact's confirmed phone calls without a chat, and an agent only the first (ca2-e)", async () => {
    const c = await chat(), other = await chat(), bare = { contact: c.contact };
    const sameContact = (await one("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id", [A, ownerA, c.contact, second])).id as string;
    const account = (await one("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,'voice.test','unused',$3) RETURNING id",
      [A, `1784${seed}`, ownerA])).id as string;
    const insta = (await one("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id", [A, ownerA, c.contact, account])).id as string;
    const own = await ai(c, { minutes: 5 }), phone = await ai(bare, { minutes: 4 }), whatsapp = await wa(c, { minutes: 3 });
    const ofInsta = await ai({ contact: c.contact, conversation: insta }, { minutes: 2 });
    // Never: not confirmed, a browser test, a call of nobody, of another contact, and one that is a WhatsApp call already.
    await ai(bare, { confirmed: false });
    await ai(c, { confirmed: false });
    await ai(bare, { channel: 'web_test', startedBy: ownerA });
    await ai(null, { phone: '919000012345' });
    await ai({ contact: other.contact });
    await ai(c, { channel: 'whatsapp', whatsappCall: whatsapp });
    const of = async (ctx: Member, conversation: string, query = '') => ids(await list(ctx, `conversation_id=${conversation}${query}`));
    for (const member of [owner, admin]) {
      expect(await of(member, c.conversation)).toEqual([whatsapp, phone, own]);
      expect(await of(member, sameContact)).toEqual([phone]);
      expect(await of(member, insta)).toEqual([ofInsta]);
    }
    expect(await of(owner, c.conversation, '&source=voice')).toEqual([phone, own]);
    expect(ids(await pagesOf(owner, `conversation_id=${c.conversation}&limit=1`))).toEqual([whatsapp, phone, own]);
    // The phone call without a chat is for owners and admins only (voiceCallVisibleSql), also through the chat.
    expect(await of(agent, c.conversation)).toEqual([whatsapp, own]);
    expect(await of(agent, sameContact)).toEqual([]);
    expect(await of(scoped, c.conversation)).toEqual([]);
    expect(await of(viewer, c.conversation)).toEqual([whatsapp]);
    expect(await of(otherOwner, c.conversation)).toEqual([]);
    expect(await of(owner, randomUUID())).toEqual([]);
  });

  it('says "not confirmed" only after the provider records were read past the end of the call', async () => {
    const id = await ai(await chat(), { confirmed: false });
    expect((await voiceOf(owner, id)).confirmation).toBe('cannot_check');
    // Read to one minute after the start: five minutes are taken off, so not yet past the end.
    await readTo(new Date(at(0).getTime() + 60_000));
    expect((await voiceOf(owner, id)).confirmation).toBe('cannot_check');
    await readTo(new Date());
    expect((await voiceOf(owner, id)).confirmation).toBe('not_confirmed');
    await db.query('UPDATE voice_calls SET provider_confirmed_at=now() WHERE id=$1', [id]);
    expect((await voiceOf(owner, id)).confirmation).toBe('confirmed');
  });

  it('masks every number for a masked member', async () => {
    const phone = `+9198${seed}`, unknown = `9170${seed}`;
    const c = await chat({ phone });
    await ai(c);
    await wa(c, { minutes: 1 });
    // A caller no contact holds, in a conversation the member sees.
    await ai({ conversation: c.conversation }, { minutes: 2, phone: unknown });
    const shown = await list(masked);
    expect(shown).toHaveLength(3);
    for (const digits of [phone.slice(1), unknown]) {
      expect(JSON.stringify(await list(agent))).toContain(digits);
      expect(JSON.stringify(shown)).not.toContain(digits);
    }
    expect((shown[2] as VoiceCallListItem).remote_phone).toBeTruthy();
  });

  describe('the contact timeline (ca2-e)', () => {
    beforeEach(() => vi.stubEnv('VOICE_AGENT_ENABLED', 'true'));
    afterEach(async () => {
      vi.unstubAllEnvs();
      await db.query('DELETE FROM domain_events WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    });
    const voiceIds = async (ctx: Member, contact: string) => (await contactTimeline(ctx, contact, null))!.voice_calls?.map((call) => call.id);

    it('lists each confirmed call once, not its event, and has no key while AI calling is off', async () => {
      const c = await chat(), bare = { contact: c.contact };
      const own = await ai(c, { minutes: 2 }), phone = await ai(bare, { minutes: 1, status: 'missed' }), whatsapp = await wa(c, { minutes: 3 });
      await ai(bare, { confirmed: false });
      await ai(bare, { channel: 'web_test', startedBy: ownerA });
      await ai(c, { channel: 'whatsapp', whatsappCall: whatsapp });
      for (const type of ['voice_call.missed', 'voice_field.proposed'])
        await db.query("INSERT INTO domain_events(account_id,type,subject_kind,subject_id,contact_id,data) VALUES($1,$2,'voice_call',$3,$4,'{}')", [A, type, phone, c.contact]);
      const shown = (await contactTimeline(owner, c.contact, null))!;
      expect(shown).toEqual({ events: [], voice_calls: [expect.objectContaining({ kind: 'voice', id: phone, returned: true, confirmation: 'confirmed' }), expect.objectContaining({ id: own })], next_cursor: null });
      expect(JSON.stringify(shown)).not.toMatch(/SCL_|prov_|secret_engine/);
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      expect(await contactTimeline(owner, c.contact, null)).toEqual({ events: [], next_cursor: null });
    });

    it('gives an agent only the calls of the chats they see, a member without voice.use no key, and another workspace nothing', async () => {
      const c = await chat();
      const own = await ai(c, { minutes: 2 }), phone = await ai({ contact: c.contact }, { minutes: 1 });
      expect(await voiceIds(admin, c.contact)).toEqual([phone, own]);
      expect(await voiceIds(agent, c.contact)).toEqual([own]);
      expect(await voiceIds(scoped, c.contact)).toEqual([]);
      expect(await contactTimeline(viewer, c.contact, null)).not.toHaveProperty('voice_calls');
      expect(await contactTimeline(otherOwner, c.contact, null)).toBeNull();
      const [seen] = (await contactTimeline(masked, c.contact, null))!.voice_calls!;
      expect(seen.id).toBe(own);
      expect(seen.contact!.phone).not.toBe((await contactTimeline(agent, c.contact, null))!.voice_calls![0].contact!.phone);
      await db.query("INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'agent','voice.use',$2)", [A, ownerA]);
      expect(await contactTimeline(agent, c.contact, null)).not.toHaveProperty('voice_calls');
      expect(await voiceIds(owner, c.contact)).toEqual([phone, own]);
    });

    it('puts every call on exactly one page, also one at the time where a page ends', async () => {
      const c = await chat();
      const events: Date[] = Array.from({ length: 35 }, (_, i) => at(i * 10));
      for (const time of events) await db.query("INSERT INTO domain_events(account_id,type,subject_kind,subject_id,contact_id,data,occurred_at) VALUES($1,'deal.stage_changed','deal',$2,$3,'{}',$4)",
        [A, randomUUID(), c.contact, time]);
      const calls: string[] = [];
      for (const startedAt of [new Date(BASE + 60_000), events[29], at(295), at(5000)]) calls.push(await ai({ contact: c.contact }, { startedAt }));
      const first = (await contactTimeline(owner, c.contact, null))!, next = (await contactTimeline(owner, c.contact, first.next_cursor))!;
      expect([first.voice_calls!.map((call) => call.id), next.voice_calls!.map((call) => call.id)]).toEqual([calls.slice(0, 2), calls.slice(2)]);
      expect(next.next_cursor).toBeNull();
    });
  });

  it('counts the last 30 days: confirmed calls the member may see, without browser tests (ca2-e)', async () => {
    const none = { calls: 0, answered: 0, missed: 0, returned: 0, talk_seconds: 0 };
    expect(await voiceStats(owner)).toEqual(none);
    const c = await chat(), d = await chat(), b = await chat({ account: B });
    await ai(c, { minutes: 50, talk: 40 });
    await ai(c, { minutes: 40, status: 'missed' });
    // Without a length: 60 seconds between the answer and the end. It also returns the missed call above.
    await ai({ contact: c.contact }, { minutes: 30 });
    await ai(d, { minutes: 20, status: 'failed', answered: false });
    await ai(null, { minutes: 10, status: 'unknown', phone: '919000012345' });
    // Not counted: not confirmed, a browser test, older than 30 days, another workspace.
    await ai(c, { confirmed: false });
    await ai(null, { channel: 'web_test', startedBy: ownerA });
    await ai(c, { startedAt: new Date(Date.now() - 30 * 86_400_000 - 60_000) });
    await ai(b, { account: B, talk: 7 });
    expect(await voiceStats(owner)).toEqual({ calls: 5, answered: 2, missed: 2, returned: 1, talk_seconds: 100 });
    expect(await voiceStats(agent)).toEqual({ calls: 3, answered: 1, missed: 2, returned: 1, talk_seconds: 40 });
    expect(await voiceStats(scoped)).toEqual(none);
    expect(await voiceStats(otherOwner)).toEqual({ calls: 1, answered: 1, missed: 0, returned: 0, talk_seconds: 7 });
    // Just inside the 30 days.
    await ai(c, { startedAt: new Date(Date.now() - 30 * 86_400_000 + 60_000), talk: 1 });
    expect((await voiceStats(owner)).calls).toBe(6);
  });
});
