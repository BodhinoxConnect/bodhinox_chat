import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';

// A06 on PostgreSQL: a random split with up to 12 paths (115) and the contact's own time zone (146). Meta's HTTP call and
// webhook delivery are the only fakes.
vi.mock('@/lib/webhooks/deliver', async (load) => ({
  ...(await load<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { databaseAdmin } from './admin-client';
import { contactTimeZone } from './contact-time-zone';
import { dispatchInboundToFlows, handleFlowTimer } from './engine';
import { evaluateConditionNode } from './engine/crm';
import { ALL_CAPABILITIES } from './node-registry';
import type { ConditionNodeConfig, FlowRunRow } from './types';
import { publishFlow } from './versions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

type Node = [key: string, type: string, config: Record<string, unknown>];
const A = randomUUID(), B = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-7);
const sent: string[] = [];
let owner: pg.Client;
let counter = 0;
let widget = '';
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const inA = <T>(fn: () => Promise<T>) => withJobScope({ accountId: A, role: 'owner' }, fn);
const DUBAI = '97150', USA = '1415555', INDIA = '9198';

async function flow(nodes: Node[]) {
  const id = randomUUID(), keyword = `opt${seed}n${++counter}x`;
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,$3,'Options','draft','keyword',$4,'start','whatsapp')`, [id, A, user, JSON.stringify({ keywords: [keyword] })]);
  for (const [key, type, cfg] of nodes)
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, id, key, type, JSON.stringify(cfg)]);
  return { id, keyword };
}
const publish = (flowId: string) => withTenant({ accountId: A, userId: user, role: 'owner' }, (tx) =>
  publishFlow(tx, { accountId: A, flowId, userId: user, caps: ALL_CAPABILITIES }));
const live = async (nodes: Node[]) => { const f = await flow(nodes); await publish(f.id); return f; };

/** A contact with a number that starts with `prefix` (null: no number) and a chat. */
async function customer(prefix: string | null, channel: 'whatsapp' | 'webchat' = 'whatsapp', account = A) {
  const contact = randomUUID(), conversation = randomUUID();
  const phone = prefix === null ? null : `${prefix}${String(++counter).padStart(4, '0')}${seed}`.slice(0, prefix === USA ? 11 : 12);
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [contact, account, user, 'Asha', phone]);
  await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status,channel,web_widget_id) VALUES($1,$2,$3,$4,'open',$5,$6)",
    [conversation, account, user, contact, channel, channel === 'webchat' ? widget : null]);
  return { contact, conversation };
}
type Customer = Awaited<ReturnType<typeof customer>>;
const say = async (c: Customer, text: string) => {
  const id = `wamid.in.${randomUUID()}`;
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text',$3,$4)",
    [A, c.conversation, text, id]);
  return inA(() => dispatchInboundToFlows({ accountId: A, userId: user, contactId: c.contact,
    conversationId: c.conversation, message: { kind: 'text', text, meta_message_id: id }, isFirstInboundMessage: false }));
};
const runOf = async (flowId: string, contact: string) => (await q('SELECT * FROM flow_runs WHERE flow_id=$1 AND contact_id=$2', [flowId, contact]))[0];
/** "HH:MM" of an instant in a zone. */
const clock = (at: Date, timeZone: string) => new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' }).format(at);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Flow step options (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Options','test-only-hash')", [user, `${user}@example.invalid`]);
    for (const id of [A, B]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Options',$2)", [id, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [id, user]);
    }
    await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,'waba-options',$4,'connected',true)`, [A, user, `pn-${A.slice(0, 8)}`, encrypt('token-test')]);
    widget = (await q('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3) RETURNING id', [A, 'Site', `wk_${randomUUID().replace(/-/g, '').slice(0, 24)}`]))[0].id;
  });
  beforeEach(() => {
    vi.stubEnv('FLOW_STEP_OPTIONS_ENABLED', 'true');
    sent.length = 0;
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      sent.push((JSON.parse(String(init?.body)) as { text?: { body: string } }).text?.body ?? '');
      return Response.json({ messages: [{ id: `wamid.options.${randomUUID()}` }] });
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1)', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1)', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('up to 12 paths', () => {
    const letters = (count: number) => [...'ABCDEFGHIJKLM'].slice(0, count);
    const split = (count: number): Node[] => [
      ['start', 'start', { next_node_key: 'split' }],
      ['split', 'randomizer', { sticky: false, paths: letters(count).map((id, i) => ({ id, weight: i ? 7 : 100 - 7 * (count - 1), next_node_key: `say_${id}` })) }],
      ...letters(count).map((id): Node => [`say_${id}`, 'send_message', { text: `Path ${id}`, next_node_key: '' }]),
    ];
    /** Sends one customer down path number `i`. */
    const walk = async (keyword: string, count: number, i: number) => {
      vi.spyOn(Math, 'random').mockReturnValue(i ? (100 - 7 * (count - i)) / 100 + 0.001 : 0);
      await say(await customer(INDIA), keyword);
      vi.restoreAllMocks();
    };

    it('publishes and runs 12 paths, and refuses 13', async () => {
      const { keyword } = await live(split(12));
      for (let i = 0; i < 12; i++) await walk(keyword, 12, i);
      expect(sent).toEqual(letters(12).map((id) => `Path ${id}`));
      await expect(publish((await flow(split(13))).id)).rejects.toMatchObject({ code: 'invalid' });
    });

    it('with the switch off publishes 6 but not 7, and a live flow with 12 goes on', async () => {
      const { id, keyword } = await live(split(12));
      vi.stubEnv('FLOW_STEP_OPTIONS_ENABLED', '');
      await walk(keyword, 12, 11);
      expect(sent).toEqual(['Path L']);
      await expect(publish(id)).rejects.toMatchObject({ code: 'invalid' });
      await expect(publish((await flow(split(7))).id)).rejects.toMatchObject({ code: 'invalid' });
      await publish((await flow(split(6))).id);
    });
  });

  describe("the contact's own time zone", () => {
    // Not a time that is near now in Dubai, so the pause always has to wait for it.
    const nine = ['08', '09'].includes(clock(new Date(), 'Asia/Dubai').slice(0, 2)) ? '15:00' : '09:00';
    const pause = (extra: Record<string, unknown> = {}): Node[] => [
      ['start', 'start', { next_node_key: 'wait' }],
      ['wait', 'smart_delay', { mode: 'duration', amount: 1, unit: 'seconds', send_window: { from: nine, to: nine.replace(':00', ':01'), weekdays: [] },
        timezone: 'Europe/London', contact_timezone: true, next_node_key: 'hello', ...extra }],
      ['hello', 'send_message', { text: 'Good morning', next_node_key: '' }],
    ];

    it('a pause until 9:00 ends at 9:00 in Dubai for a number from Dubai, once, and the run log does not tell the time', async () => {
      const { id, keyword } = await live(pause());
      const c = await customer(DUBAI);
      await say(c, keyword);
      const run = await runOf(id, c.contact);
      expect(clock(run.delay_until, 'Asia/Dubai')).toBe(nine);
      expect(run.delay_until.getTime() - Date.now()).toBeLessThan(24 * 3_600_000);
      const events = await q('SELECT event_type,payload FROM flow_run_events WHERE flow_run_id=$1', [run.id]);
      expect(events.filter((e) => e.event_type === 'delay_scheduled')).toEqual([{ event_type: 'delay_scheduled', payload: { contact_timezone: true } }]);
      expect(JSON.stringify(events)).not.toMatch(/Dubai|"AE"|97150/);

      // Turning the switch off does not move a pause that already waits.
      vi.stubEnv('FLOW_STEP_OPTIONS_ENABLED', '');
      expect(sent).toEqual([]);
      await q("UPDATE flow_runs SET delay_until=now()-interval '1 second' WHERE id=$1", [run.id]);
      const timer = { accountId: A, runId: run.id, nodeKey: 'wait', seq: run.transition_seq, kind: 'delay' as const };
      await inA(() => handleFlowTimer(timer));
      await inA(() => handleFlowTimer(timer));
      expect(sent).toEqual(['Good morning']);
    });

    it('uses the zone of the step, then of the workspace, when the number does not decide, there is none, or the switch is off', async () => {
      const own = await live(pause()), workspace = await live(pause({ timezone: undefined }));
      const end = async (f: { id: string; keyword: string }, prefix: string | null) => {
        const c = await customer(prefix);
        await say(c, f.keyword);
        return (await runOf(f.id, c.contact)).delay_until as Date;
      };
      expect(clock(await end(own, USA), 'Europe/London')).toBe(nine);
      expect(clock(await end(workspace, USA), 'Asia/Kolkata')).toBe(nine);
      vi.stubEnv('FLOW_STEP_OPTIONS_ENABLED', '');
      const off = await customer(DUBAI);
      await say(off, own.keyword);
      const run = await runOf(own.id, off.contact);
      expect(clock(run.delay_until, 'Europe/London')).toBe(nine);
      expect((await q("SELECT payload FROM flow_run_events WHERE flow_run_id=$1 AND event_type='delay_scheduled'", [run.id]))[0].payload)
        .toEqual({ seconds: expect.any(Number), until: run.delay_until.toISOString() });
    });

    it('a fixed date is wall time where the contact is', async () => {
      const day = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
      const { id, keyword } = await live(pause({ mode: 'until_date', date: `${day}T18:30`, amount: undefined, unit: undefined, send_window: undefined }));
      const c = await customer(DUBAI);
      await say(c, keyword);
      expect(Math.abs((await runOf(id, c.contact)).delay_until.getTime() - Date.parse(`${day}T18:30:00+04:00`))).toBeLessThan(2_000);
    });

    it("a condition reads the contact's clock and date, but not in a website chat, nor with the switch off", async () => {
      const hour = 3_600_000, now = Date.now();
      // The two hours around now in Dubai; Honolulu, the zone of the step, is 14 hours behind.
      const rules = [{ subject: 'time', subject_key: '', operator: 'between', value: clock(new Date(now - hour), 'Asia/Dubai'), value2: clock(new Date(now + hour), 'Asia/Dubai') }];
      const cfg = { rules, timezone: 'Pacific/Honolulu', contact_timezone: true, true_next: 'a', false_next: 'b' } as unknown as ConditionNodeConfig;
      const holds = (c: Customer, config = cfg) => inA(() => evaluateConditionNode(databaseAdmin(),
        { id: randomUUID(), account_id: A, contact_id: c.contact, conversation_id: c.conversation, vars: {} } as unknown as FlowRunRow, config));
      const dubai = await customer(DUBAI);
      expect(await holds(dubai)).toBe(true);
      expect(await holds(await customer(USA))).toBe(false);
      expect(await holds(dubai, { ...cfg, contact_timezone: undefined })).toBe(false);
      expect(await holds(await customer(DUBAI, 'webchat'))).toBe(false);
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
      expect(await holds(dubai, { ...cfg, rules: [{ subject: 'date', subject_key: '', operator: 'equals', value: today }] } as ConditionNodeConfig)).toBe(true);
      vi.stubEnv('FLOW_STEP_OPTIONS_ENABLED', '');
      expect(await holds(dubai)).toBe(false);
    });

    it('never reads a contact of another workspace', async () => {
      const other = await customer(DUBAI, 'whatsapp', B), mine = await customer(DUBAI);
      const zone = (contact: string | null) => withTenant({ accountId: A, role: 'owner' }, (tx) => contactTimeZone(tx, A, contact), getWorkerPrisma());
      expect([await zone(mine.contact), await zone(other.contact), await zone(null)]).toEqual(['Asia/Dubai', null, null]);
    });
  });
});
