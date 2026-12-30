// v3.3-a on a real PostgreSQL. Public reply wordings: they take turns per Instagram account, comments answered at once take
// different turns, a retry keeps its wording, the username is filled in or left out, and one public reply per comment and
// "an unclear result is never sent again" hold with either switch state. Also the account's fewest wordings (settings,
// audit, publishing) and "Suggest keywords" (access, the post's owner, nothing of a comment kept or logged). Meta is never
// called: fetch is stubbed per test.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { publishFlow } from '@/lib/flows/versions';
import { encrypt } from '@/lib/whatsapp/encryption';
import { getAutomationSettings, updateAutomationSettings } from './automation-settings';
import { pickPublicReply } from './comment-matching';
import { keywordSuggestions } from './keyword-suggestions';
import { postCommentPublicReply } from './private-reply';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const REPLY_SWITCH = 'IG_PUBLIC_REPLY_V2_ENABLED', MATCH_SWITCH = 'IG_COMMENT_MATCH_V2_ENABLED';
const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test', [REPLY_SWITCH]: 'true', [MATCH_SWITCH]: 'true',
};
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const admin = { accountId: accountA, userId: ownerA, role: 'owner' as const };
const agent = { accountId: accountA, userId: agentA, role: 'agent' as const };
const adminB = { accountId: accountB, userId: ownerB, role: 'owner' as const };
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let igA = '', igA2 = '', igB = '', igNoComments = '';
let n = 0;
const next = (prefix: string) => `${prefix}${seed}${String(++n).padStart(4, '0')}`;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** Graph stub: what was posted under comments, and how often a comment was read. */
function graph(answers: { username?: unknown; read?: () => Response; reply?: () => Response } = {}) {
  const posted: string[] = [];
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posted.push((JSON.parse(String(init.body)) as { message: string }).message);
      return answers.reply?.() ?? json(200, { id: next('179') });
    }
    reads++;
    return answers.read?.() ?? json(200, { id: /\/(\d+)\?/.exec(String(input))?.[1], text: 'secret comment', username: answers.username });
  }));
  return { posted, reads: () => reads };
}
async function addEvent(ig = igA, account = accountA) {
  const commentId = next('18');
  const id = (await owner.query<{ id: string }>(`INSERT INTO instagram_comment_events(account_id,instagram_account_id,comment_id,media_id,from_igsid)
    VALUES($1,$2,$3,$4,$5) RETURNING id`, [account, ig, commentId, next('17'), next('7')])).rows[0].id;
  return { id, commentId };
}
const rowOf = async (id: string) => (await owner.query<{ variant: number | null; at: Date | null; reply: string | null }>(
  'SELECT public_reply_variant AS variant, public_reply_at AS at, public_reply_id AS reply FROM instagram_comment_events WHERE id=$1', [id])).rows[0];
const cursors = async (ig: string) => (await owner.query<{ next_index: number; last_text_hash: string | null }>(
  'SELECT next_index, last_text_hash FROM instagram_public_reply_cursors WHERE instagram_account_id=$1', [ig])).rows;
const reply = (id: string, wordings: string | string[], account = accountA) => postCommentPublicReply(account, id, wordings);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('comment keywords and public reply wordings on PostgreSQL (v3.3-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Comment keyword test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, agentA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Comment keywords A',$2),($3,'Comment keywords B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')",
      [accountA, ownerA, agentA, accountB, ownerB]);
    const addAccount = async (accountId: string, userId: string, scopes = SCOPES) => (await owner.query<{ id: string }>(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,'myshop',$3,$4,$5) RETURNING id`, [accountId, next('81'), encrypt('test-only-ig-token'), scopes, userId])).rows[0].id;
    igA = await addAccount(accountA, ownerA);
    igA2 = await addAccount(accountA, ownerA);
    igB = await addAccount(accountB, ownerB);
    igNoComments = await addAccount(accountA, ownerA, SCOPES.slice(0, 2));
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    await owner.query('DELETE FROM instagram_public_reply_cursors WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, agentA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('public reply wordings', () => {
    it('take turns, across automations of one account, and skip the wording posted last', async () => {
      const { posted } = graph();
      const [one, two] = [['Sent', 'Check your DM'], ['Check your DM', 'Sent', 'Look inside']];
      for (const wordings of [one, two, one, two, one, two, two, one]) expect(await reply((await addEvent()).id, wordings)).toBe('posted');
      expect(posted).toHaveLength(8);
      posted.forEach((text, i) => { if (i) expect(text).not.toBe(posted[i - 1]); });
      expect(posted[0]).toBe('Sent');

      // Another account has its own turns; one wording is simply repeated.
      posted.length = 0;
      expect(await reply((await addEvent(igA2)).id, one)).toBe('posted');
      expect(await reply((await addEvent(igA2)).id, ['Sent'])).toBe('posted');
      expect(posted).toEqual(['Sent', 'Sent']);
      // Only a hash of the wording is kept.
      for (const cursor of [...await cursors(igA), ...await cursors(igA2)]) expect(cursor.last_text_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('comments answered at the same time get different wordings, each once', async () => {
      const { posted } = graph();
      const wordings = ['A', 'B', 'C', 'D', 'E'];
      const events = await Promise.all(wordings.map(() => addEvent()));
      expect(await Promise.all(events.map((event) => reply(event.id, wordings)))).toEqual(Array(5).fill('posted'));
      expect([...posted].sort()).toEqual(wordings);
      expect((await cursors(igA))[0].next_index).toBe(5);
    });

    it('a retry keeps the wording chosen first, and two jobs for one comment post once', async () => {
      const { posted } = graph();
      const wordings = ['A', 'B', 'C'];
      // As a crash between the reservation and the send leaves it.
      const crashed = await addEvent();
      await owner.query('UPDATE instagram_comment_events SET public_reply_at=now(), public_reply_variant=2 WHERE id=$1', [crashed.id]);
      expect(await reply(crashed.id, wordings)).toBe('posted');
      expect(posted).toEqual(['C']);
      expect(await cursors(igA)).toEqual([]);
      expect(await reply(crashed.id, wordings)).toBe('posted');
      // The list became shorter meanwhile: another turn is taken, still one reply.
      const shorter = await addEvent();
      await owner.query('UPDATE instagram_comment_events SET public_reply_at=now(), public_reply_variant=4 WHERE id=$1', [shorter.id]);
      expect(await reply(shorter.id, wordings)).toBe('posted');
      expect(await rowOf(shorter.id)).toMatchObject({ variant: 0 });
      const twice = await addEvent();
      expect(await Promise.all([reply(twice.id, wordings), reply(twice.id, wordings)])).toContain('posted');
      expect(posted).toEqual(['C', 'A', 'B']);
    });

    it('an unclear result is never sent again, whatever the switch says next, and takes no other turn', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const meta = graph({ reply: () => json(500, { error: { message: 'x', code: 2 } }), username: 'asha' });
      const event = await addEvent();
      const wordings = ['Hi @{{username}}', 'Sent'];
      expect(await reply(event.id, wordings)).toBe('unknown');
      expect(await rowOf(event.id)).toMatchObject({ variant: 0, at: expect.any(Date), reply: null });
      const before = await cursors(igA);
      expect(await reply(event.id, wordings)).toBe('unknown');
      vi.stubEnv(REPLY_SWITCH, '');
      expect(await reply(event.id, wordings)).toBe('unknown');
      expect(meta.posted).toEqual(['Hi @asha']);
      // The username is not read again when nothing may be sent.
      expect(meta.reads()).toBe(1);
      expect(await cursors(igA)).toEqual(before);

      // The other way round: unclear with the switch off, then on.
      const old = await addEvent();
      expect(await reply(old.id, ['One', 'Two'])).toBe('unknown');
      vi.stubEnv(REPLY_SWITCH, 'true');
      expect(await reply(old.id, ['One', 'Two'])).toBe('unknown');
      expect(meta.posted).toHaveLength(2);
      expect(await cursors(igA)).toEqual(before);
    });

    it('a refused reply frees its slot and is not posted again', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const meta = graph({ reply: () => json(400, { error: { message: 'x', code: 100 } }) });
      const event = await addEvent();
      expect(await reply(event.id, ['A', 'B'])).toBe('rejected');
      expect((await rowOf(event.id)).at).toBeNull();
      await reply(event.id, ['A', 'B']);
      expect(meta.posted).toEqual(['A']);
    });

    it('fills in the username, or posts without it when it is missing, unusual or cannot be read', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const wordings = ['Thanks @{{username}}! Check your DM'];
      const answers = [
        { username: 'asha.k_9', text: 'Thanks @asha.k_9! Check your DM' },
        ...[undefined, '', 'bad name', 'x'.repeat(31), '{{vars.phone}}'].map((username) => ({ username, text: 'Thanks! Check your DM' })),
      ];
      for (const { username, text } of answers) {
        const meta = graph({ username });
        expect(await reply((await addEvent()).id, wordings)).toBe('posted');
        expect(meta.posted, String(username)).toEqual([text]);
        expect(meta.reads()).toBe(1);
      }
      const unreadable = graph({ read: () => json(400, { error: { message: 'gone', code: 100 } }) });
      expect(await reply((await addEvent()).id, wordings)).toBe('posted');
      expect(unreadable.posted).toEqual(['Thanks! Check your DM']);
      // A wording without it reads nothing, and a text a person or the AI wrote is posted as it is.
      const plain = graph({ username: 'asha' });
      expect(await reply((await addEvent()).id, ['Sent'])).toBe('posted');
      const typed = await addEvent();
      expect(await reply(typed.id, 'Hi {{username}}')).toBe('posted');
      expect(plain.posted).toEqual(['Sent', 'Hi {{username}}']);
      expect(plain.reads()).toBe(0);
      expect(await rowOf(typed.id)).toMatchObject({ variant: null });
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/asha|secret comment/);
      const kept = await owner.query('SELECT count(*)::int AS n FROM instagram_comment_events e WHERE account_id=$1 AND e::text LIKE $2', [accountA, '%asha%']);
      expect(kept.rows).toEqual([{ n: 0 }]);
    });

    it('switch off: the pick by comment id as before, no turn taken, a wording with the username skipped', async () => {
      vi.stubEnv(REPLY_SWITCH, '');
      const meta = graph({ username: 'asha' });
      const wordings = ['One', 'Two', 'Three'];
      for (let i = 0; i < 4; i++) {
        const event = await addEvent();
        expect(await reply(event.id, ['Hi @{{username}}', ...wordings])).toBe('posted');
        expect(meta.posted.at(-1)).toBe(pickPublicReply(wordings, event.commentId, () => true));
        expect(await rowOf(event.id)).toMatchObject({ variant: null });
      }
      expect(await reply((await addEvent()).id, ['Hi @{{username}}'])).toBe('rejected');
      expect(meta.posted).toHaveLength(4);
      expect(meta.reads()).toBe(0);
      expect(await cursors(igA)).toEqual([]);
    });

    it('a reply one of the limits stops takes no turn', async () => {
      const meta = graph();
      vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
      await owner.query('UPDATE instagram_accounts SET public_reply_hourly_limit=1 WHERE id=$1', [igA2]);
      await owner.query('UPDATE instagram_comment_events SET public_reply_at=NULL WHERE instagram_account_id=$1', [igA2]);
      try {
        expect(await reply((await addEvent(igA2)).id, ['A', 'B'])).toBe('posted');
        const capped = await addEvent(igA2);
        expect(await reply(capped.id, ['A', 'B'])).toBe('capped_hour');
        expect(await rowOf(capped.id)).toEqual({ variant: null, at: null, reply: null });
        expect((await cursors(igA2))[0].next_index).toBe(1);
        expect(meta.posted).toEqual(['A']);
      } finally {
        await owner.query('UPDATE instagram_accounts SET public_reply_hourly_limit=NULL WHERE id=$1', [igA2]);
      }
    });

    it('stays inside its workspace: another one reaches neither the comment nor the turns', async () => {
      const meta = graph();
      const theirs = await addEvent(igB, accountB);
      expect(await reply(theirs.id, ['A', 'B'])).toBe('unavailable');
      expect(await reply(theirs.id, ['A', 'B'], accountB)).toBe('posted');
      expect(meta.posted).toEqual(['A']);
      const seen = (actor: typeof admin) => withTenant(actor, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 AS found FROM instagram_public_reply_cursors`);
      expect(await seen(admin)).toEqual([]);
      expect(await seen(adminB)).toHaveLength(1);
      await expect(withTenant(adminB, (tx) => tx.$executeRaw`UPDATE instagram_public_reply_cursors SET next_index=9`)).rejects.toThrow();
    });
  });

  describe('fewest public reply wordings', () => {
    it('an admin sets it with an audit row; others, other workspaces and a switch that is off cannot', async () => {
      expect((await getAutomationSettings(agent, igA)).publicReplyMinWordings).toBe(1);
      expect(await updateAutomationSettings(admin, igA, { publicReplyMinWordings: 3 })).toEqual({ instagramAccountId: igA, publicReplyMinWordings: 3 });
      expect((await getAutomationSettings(agent, igA2)).publicReplyMinWordings).toBe(1);
      await expect(updateAutomationSettings(agent, igA, { publicReplyMinWordings: 2 })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(updateAutomationSettings(adminB, igA, { publicReplyMinWordings: 2 })).rejects.toMatchObject({ code: 'not_found' });
      for (const value of [0, 6, 1.5]) await expect(updateAutomationSettings(admin, igA, { publicReplyMinWordings: value })).rejects.toMatchObject({ code: 'invalid_request' });
      vi.stubEnv(REPLY_SWITCH, '');
      vi.stubEnv('INSTAGRAM_OWNER_LIMITS_ENABLED', 'true');
      await expect(updateAutomationSettings(admin, igA, { publicReplyMinWordings: 2 })).rejects.toMatchObject({ code: 'instagram_not_enabled' });
      expect(await getAutomationSettings(admin, igA)).not.toHaveProperty('publicReplyMinWordings');
      const audits = await owner.query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='instagram.automation_settings.update'", [accountA]);
      expect(audits.rows).toEqual([{ metadata: { public_reply_min_wordings: 3 } }]);
      await expect(owner.query('UPDATE instagram_accounts SET public_reply_min_wordings=6 WHERE id=$1', [igA])).rejects.toThrow(/min_wordings_check/);
    });

    it('is asked for when a comment automation is set live, only while the switch is on', async () => {
      await owner.query('UPDATE instagram_accounts SET public_reply_min_wordings=2 WHERE id=$1', [igA]);
      const publish = async (trigger: Record<string, unknown>) => {
        const flowId = (await owner.query<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
          VALUES($1,$2,'Wordings','ig_comment',$3,'start','instagram') RETURNING id`, [accountA, ownerA, { post_scope: 'any', instagram_account_id: igA, ...trigger }])).rows[0].id;
        for (const [key, type, config] of [['start', 'start', { next_node_key: 'pr' }], ['pr', 'ig_private_reply', { text: 'Your link', next_node_key: 'done' }], ['done', 'end', {}]] as const)
          await owner.query('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [accountA, flowId, key, type, config]);
        return withTenant(admin, (tx) => publishFlow(tx, { accountId: accountA, flowId, userId: ownerA, role: 'owner', caps: {} })).then(() => 'live',
          (error: { details?: { issues?: { field?: string }[] }; issues?: { field?: string }[] }) => JSON.stringify(error));
      };
      expect(await publish({ public_replies: ['One'] })).toContain('trigger_config.public_replies');
      expect(await publish({ public_replies: ['One', 'Two'] })).toBe('live');
      expect(await publish({})).toBe('live');
      expect(await publish({ include_keywords: ['price'], include_mode: 'word' })).toBe('live');
      vi.stubEnv(REPLY_SWITCH, '');
      vi.stubEnv(MATCH_SWITCH, '');
      expect(await publish({ public_replies: ['One'] })).toBe('live');
      expect(await publish({ include_keywords: ['price'], include_mode: 'word' })).toContain('trigger_config.include_mode');
    });
  });

  describe('keyword suggestions', () => {
    const media = '17890000000000001';
    const page = (from: number, texts: string[], after?: string) => json(200, {
      data: texts.map((text, i) => ({ id: String(9_000_000 + from + i), text, username: `person${from + i}`, from: { id: String(5_000 + from + i) } })),
      ...(after ? { paging: { cursors: { after }, next: 'https://graph.example/next' } } : {}),
    });
    /** Graph stub: the post's owner, then its comments, 25 a page, for as many pages as asked. */
    const stub = async (options: { ownerId?: string; pages?: number } = {}) => {
      const igUser = (await owner.query<{ ig_user_id: string }>('SELECT ig_user_id FROM instagram_accounts WHERE id=$1', [igA])).rows[0].ig_user_id;
      const urls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
        const url = String(input);
        urls.push(url);
        if (!url.includes('/comments')) return json(200, { id: media, owner: { id: options.ownerId ?? igUser } });
        const index = urls.filter((u) => u.includes('/comments')).length;
        return page(index * 25, Array.from({ length: 25 }, (_, i) => (i < 3 ? 'Price of the blue one? my number is 98765' : 'lovely private words' + i)), index < (options.pages ?? 1) ? `cursor${index}` : undefined);
      }));
      return urls;
    };

    it('an admin gets the words of the chosen post; at most 8 pages are read, and no comment is kept or logged', async () => {
      const logs = (['log', 'warn', 'error', 'info'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
      const urls = await stub({ pages: 20 });
      const result = await keywordSuggestions(admin, igA, media);
      expect(result.comments).toBe(200);
      expect(result.words).toEqual(expect.arrayContaining(['price', 'blue', 'lovely', 'private']));
      expect(result.words.length).toBeLessThanOrEqual(10);
      expect(JSON.stringify(result)).not.toContain('98765');
      expect(urls.filter((url) => url.includes('/comments'))).toHaveLength(8);
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    });

    it('refuses a post of another account before reading its comments', async () => {
      const urls = await stub({ ownerId: '999' });
      await expect(keywordSuggestions(admin, igA, media)).rejects.toMatchObject({ code: 'invalid_request' });
      expect(urls).toHaveLength(1);
    });

    it('refuses members, other workspaces, a missing comments permission and a switch that is off, without asking Instagram', async () => {
      const urls = await stub();
      await expect(keywordSuggestions(agent, igA, media)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(keywordSuggestions(adminB, igA, media)).rejects.toMatchObject({ code: 'not_found' });
      await expect(keywordSuggestions(admin, igNoComments, media)).rejects.toMatchObject({ code: 'instagram_permission_missing' });
      await expect(keywordSuggestions(admin, igA, '../me')).rejects.toMatchObject({ code: 'invalid_request' });
      vi.stubEnv(MATCH_SWITCH, '');
      await expect(keywordSuggestions(admin, igA, media)).rejects.toMatchObject({ code: 'instagram_not_enabled' });
      expect(urls).toEqual([]);
    });

    it('answers a fixed code when Instagram throttles or fails', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => json(400, { error: { message: 'secret comment', code: 4 } })));
      await expect(keywordSuggestions(admin, igA, media)).rejects.toMatchObject({ code: 'rate_limited' });
      vi.stubGlobal('fetch', vi.fn(async () => json(500, { error: { message: 'secret comment', code: 1 } })));
      await expect(keywordSuggestions(admin, igA, media)).rejects.toMatchObject({ code: 'meta_error' });
    });
  });
});
