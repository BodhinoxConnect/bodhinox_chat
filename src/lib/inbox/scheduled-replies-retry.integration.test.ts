// Batch D on a real PostgreSQL: a scheduled WhatsApp reply Meta refuses with a rate limit is retried at most
// twice under its own intent, the claim's rules are read again before each retry, an ambiguous outcome is
// never re-sent, and the retry log carries ids and reason codes only. Meta is never called: fetch is stubbed.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { runScheduledReplies } from './scheduled-replies';

const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const account = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-7);
let owner: pg.Client;
let contact = '';
let conversation = '';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (status: number, code: number) => json(status, { error: { message: `(#${code}) refused`, type: 'OAuthException', code } });
const accepted = (id: string) => json(200, { messaging_product: 'whatsapp', contacts: [{ wa_id: '1' }], messages: [{ id }] });

/** A reply due now; returns its id. */
async function due(content: string): Promise<string> {
  return (await owner.query(
    `INSERT INTO scheduled_replies(account_id,conversation_id,channel,created_by_user_id,content,send_at)
     VALUES($1,$2,'whatsapp',$3,$4,now() - interval '1 minute') RETURNING id`, [account, conversation, user, content])).rows[0].id;
}
const reply = async (id: string) => (await owner.query(
  `SELECT s.status, s.message_id, m.status AS message_status, m.message_id AS wamid
   FROM scheduled_replies s LEFT JOIN messages m ON m.id=s.message_id WHERE s.id=$1`, [id])).rows[0];
const intentOf = async (id: string) => (await owner.query(
  'SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${account}:scheduled-reply:${id}`])).rows[0]?.status ?? null;
const log = async (messageRowId: string) => (await owner.query(
  `SELECT outcome, attempt, reason_code, message_id, provider_message_id FROM send_retry_log
   WHERE account_id=$1 AND conversation_id=$2 AND source='scheduled_reply' AND message_id=$3 ORDER BY created_at, attempt`,
  [account, conversation, messageRowId])).rows.map((r) => `${r.outcome}#${r.attempt}:${r.reason_code}${r.provider_message_id ? `:${r.provider_message_id}` : ''}`);

describe.skipIf(!ownerUrl || !workerUrl)('automatic retry of scheduled WhatsApp replies on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Scheduled retry','test-only-hash')", [user, `${user}@example.invalid`]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Scheduled retry',$2)", [account, user]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    const config = (await owner.query(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,'connected',true) RETURNING id`,
      [account, user, `pn-sr-${seed}`, encrypt('test-only-wa-token')])).rows[0].id;
    contact = (await owner.query("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Scheduled customer',$3) RETURNING id",
      [account, user, `+1421${seed}`])).rows[0].id;
    conversation = (await owner.query(
      `INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id) VALUES($1,$2,$3,'whatsapp',$4) RETURNING id`,
      [account, user, contact, config])).rows[0].id;
    // An open 24-hour window.
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status)
      VALUES($1,$2,'customer','text','hi',$3,'sent')`, [account, conversation, `wamid.in.sr.${seed}`]);
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM outbound_intents WHERE account_id=$1', [account]);
      await owner.query('DELETE FROM accounts WHERE id=$1', [account]);
      await owner.query('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('refused twice with a rate limit, then accepted: sent once, logged with the message row id', async () => {
    const id = await due('Retry me');
    const wamid = `wamid.sr.${randomUUID()}`;
    const fetchMock = vi.fn().mockResolvedValueOnce(refusal(400, 130429)).mockResolvedValueOnce(refusal(400, 130429)).mockResolvedValueOnce(accepted(wamid));
    vi.stubGlobal('fetch', fetchMock);
    await runScheduledReplies(account);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const row = await reply(id);
    expect(row).toMatchObject({ status: 'sent', message_status: 'sent', wamid });
    expect(await intentOf(id)).toBe('accepted');
    expect(await log(row.message_id)).toEqual(['retrying#1:meta_130429', 'retrying#2:meta_130429', `sent#2:meta_130429:${wamid}`]);
  });

  describe("the member's name above the text (A03 235)", () => {
    const settings = (on: boolean) => owner.query(`INSERT INTO workspace_inbox_settings(account_id,show_agent_name) VALUES($1,$2)
      ON CONFLICT (account_id) DO UPDATE SET show_agent_name=EXCLUDED.show_agent_name`, [account, on]);
    const chosen = (name: string | null) => owner.query(`INSERT INTO member_preferences(account_id,user_id,customer_name) VALUES($1,$2,$3)
      ON CONFLICT (account_id,user_id) DO UPDATE SET customer_name=EXCLUDED.customer_name`, [account, user, name]);
    /** What WhatsApp got and what is stored. */
    const outcome = async (id: string, fetchMock: ReturnType<typeof stub>) => ({
      sent: fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).text.body as string),
      ...(await owner.query('SELECT m.content_text, m.sender_name FROM scheduled_replies s JOIN messages m ON m.id=s.message_id WHERE s.id=$1', [id])).rows[0],
    });
    const stub = () => {
      const fetchMock = vi.fn<typeof fetch>(async () => accepted(`wamid.sr.${randomUUID()}`));
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    };
    const send = async (content: string) => {
      const id = await due(content), fetchMock = stub();
      await runScheduledReplies(account);
      return outcome(id, fetchMock);
    };
    beforeEach(async () => { vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true'); await settings(true); await chosen('Asha'); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it('goes out with it, read at sending time; the stored text stays clean', async () => {
      expect(await send('See you at 5')).toEqual({ sent: ['*Asha*\nSee you at 5'], content_text: 'See you at 5', sender_name: 'Asha' });
      await chosen('S.Kumar');
      expect(await send('Again')).toEqual({ sent: ['*S. Kumar*\nAgain'], content_text: 'Again', sender_name: 'S. Kumar' });
    });

    it('a text too long with the name goes without it; the longest that fits keeps it', async () => {
      const fits = 'x'.repeat(4089), long = 'x'.repeat(4090);
      expect(await send(fits)).toEqual({ sent: [`*Asha*\n${fits}`], content_text: fits, sender_name: 'Asha' });
      expect(await send(long)).toEqual({ sent: [long], content_text: long, sender_name: null });
    });

    it('no name with the switch or the setting off, or for somebody who left the workspace', async () => {
      const plain = { sent: ['Hello'], content_text: 'Hello', sender_name: null };
      await settings(false);
      expect(await send('Hello')).toEqual(plain);
      await settings(true);
      vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '');
      expect(await send('Hello')).toEqual(plain);
      vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true');
      await owner.query('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [account, user]);
      try { expect(await send('Hello')).toEqual(plain); }
      finally { await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]); }
    });

    it('a reply claimed again after a crash keeps the name of the first claim', async () => {
      const id = await due('Once'), message = randomUUID();
      await owner.query("INSERT INTO messages(id,account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,sender_name) VALUES($1,$2,$3,'agent',$4,'text','Once','sending','Asha')",
        [message, account, conversation, user]);
      await owner.query("UPDATE scheduled_replies SET status='sending', attempts=1, claimed_at=now() - interval '1 hour', message_id=$2 WHERE id=$1", [id, message]);
      await chosen('Ravi');
      const fetchMock = stub();
      await runScheduledReplies(account);
      expect(await outcome(id, fetchMock)).toEqual({ sent: ['*Asha*\nOnce'], content_text: 'Once', sender_name: 'Asha' });
    });
  });

  it('refused three times: failed, and the gave_up row names the message row', async () => {
    const id = await due('Never through');
    const fetchMock = vi.fn(async () => refusal(400, 131056));
    vi.stubGlobal('fetch', fetchMock);
    await runScheduledReplies(account);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const row = await reply(id);
    expect(row).toMatchObject({ status: 'failed', message_status: 'failed' });
    expect(await intentOf(id)).toBe('failed');
    expect(await log(row.message_id)).toEqual(['retrying#1:meta_131056', 'retrying#2:meta_131056', 'gave_up#2:meta_131056']);
  });

  it('a contact blocked during the wait stops the retry before any second call', async () => {
    const id = await due('Blocked meanwhile');
    const fetchMock = vi.fn(async () => {
      await owner.query('UPDATE contacts SET blocked_at=now() WHERE id=$1', [contact]);
      return refusal(400, 130429);
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await runScheduledReplies(account);
    } finally {
      await owner.query('UPDATE contacts SET blocked_at=NULL WHERE id=$1', [contact]);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const row = await reply(id);
    expect(row.status).toBe('failed');
    expect(await log(row.message_id)).toEqual(['retrying#1:meta_130429', 'stopped#1:blocked']);
  });

  it('an ambiguous outcome stays unknown and is never sent again', async () => {
    const id = await due('Maybe sent');
    const fetchMock = vi.fn(async () => refusal(500, 130429));
    vi.stubGlobal('fetch', fetchMock);
    await runScheduledReplies(account);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const row = await reply(id);
    expect(row.status).toBe('unknown');
    expect(await intentOf(id)).toBe('unknown');
    expect(await log(row.message_id)).toEqual([]);
    // A later run finds nothing to send.
    await runScheduledReplies(account);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
