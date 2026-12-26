// v2.4-g on PostgreSQL: the "Add to Mailchimp list" flow action. It queues one push (ids only) only after the customer's own fresh tap on
// the step's consent button, on a message the bot sent in this run; a replayed step queues no second job; a typed message, a campaign tap or an old tap skip
// email_consent_needs_button_tap and the run still goes on to its next step (it is not the consent step's cancelling skip); switched
// off it skips email_tools_off and the run carries on.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { databaseAdmin } from '@/lib/flows/admin-client';
import type { FlowAction, FlowRunRow } from '@/lib/flows/types';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { startFlowById } from '@/lib/flows/engine';
import { withJobScope } from '@/lib/jobs/scope';
import { runActions } from './actions';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture, b: TenantFixture, n = 0;

describe.skipIf(!fixtureDatabaseUrls())('Add to Mailchimp list flow action (v2.4-g)', { timeout: 120_000 }, () => {
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'v24ga' })); }, 120_000);
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  const chat = async () => {
    const [{ id: contactId }] = await q<{ id: string }>(`INSERT INTO contacts(account_id,user_id,name,phone,email) VALUES($1,$2,'Lead',$3,'lead@example.com') RETURNING id`,
      [a.accountId, a.users.owner.userId, `9181${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`]);
    const [{ id: conversationId }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel) VALUES($1,$2,$3,'whatsapp') RETURNING id`,
      [a.accountId, a.users.owner.userId, contactId]);
    return { contactId, conversationId };
  };
  const message = async (conversationId: string, sender: 'bot' | 'customer', ago: string, replyId: string | null = null, parent: string | null = null) =>
    (await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_reply_id,created_at,reply_to_message_id)
      VALUES($1,$2,$3,$4,'x',$5,$6,now()-$7::interval,$8) RETURNING id`,
    [a.accountId, conversationId, sender, replyId ? 'interactive' : 'text', `wamid.${randomUUID()}`, replyId, ago, parent]))[0].id;
  /** The customer taps "Yes" `ago` on a bot question sent `asked` ago; runs start 30 minutes ago. */
  const tap = async (conversationId: string, ago = '0 seconds', asked = '20 minutes', replyId = 'yes') =>
    message(conversationId, 'customer', ago, replyId, await message(conversationId, 'bot', asked));
  const newRun = async (c: { contactId: string; conversationId: string }) => {
    const [{ id: flow }] = await q<{ id: string }>("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Leads','manual') RETURNING id",
      [a.accountId, a.users.owner.userId]);
    return (await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,started_at)
      VALUES($1,$2,$3,$4,$5,'active','act',now()-interval '30 minutes') RETURNING *`, [a.accountId, flow, a.users.owner.userId, c.contactId, c.conversationId]))[0];
  };
  const buttons = (key: string, ...ids: string[]) =>
    ({ node_key: key, node_type: 'send_buttons', config: { text: 'Q', buttons: ids.map((id) => ({ reply_id: id, title: id, next_node_key: 'act' })) } });
  /** The run's graph: 'ask' has the consent button "yes"; 'other' asks something else with its own btn_1. */
  const graph = (...steps: ReturnType<typeof buttons>[]) => new Map(steps.map((s) => [s.node_key, s]));
  const NODES = graph(buttons('ask', 'yes', 'no'), buttons('other', 'btn_1'));
  /** Records every bot message of the chat as sent by `nodeKey` in this run (the engine's message_sent event). */
  const askedBy = (run: Record<string, unknown>, nodeKey: string, conversationId: string) => q(`INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,payload)
    SELECT account_id, $1, 'message_sent', $2, jsonb_build_object('node_type','send_buttons','whatsapp_message_id',message_id)
    FROM messages WHERE account_id=$3 AND conversation_id=$4 AND sender_type='bot'`, [run.id, nodeKey, a.accountId, conversationId]);
  const step = async (run: Record<string, unknown>, action: Record<string, unknown> = { type: 'add_to_email_list', consent_reply_id: 'yes' }, nodes = NODES) =>
    (await runActions({ db: databaseAdmin({ accountId: a.accountId, role: 'owner' }),
      run: { ...run } as unknown as FlowRunRow, nodeKey: 'act', channel: 'whatsapp', flowName: 'Leads', interpolate: async (t) => t, nodes },
    [action as FlowAction])).skipped.map((s) => s.reason);
  const jobs = (runId: unknown) => q<{ payload: Record<string, unknown>; dedupe_key: string }>(
    "SELECT payload, dedupe_key FROM jobs WHERE type='email_tools.push' AND tenant_id=$1 AND payload->>'subjectId'=$2", [a.accountId, String(runId)]);

  it("queues once after the customer's own fresh tap, ids only; a replayed step queues no second job", async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    const c = await chat();
    await tap(c.conversationId, '1 minute');
    const run = await newRun(c);
    await askedBy(run, 'ask', c.conversationId);
    expect(await step(run)).toEqual([]);
    expect(await step(run)).toEqual([]);
    const queued = await jobs(run.id);
    expect(queued).toHaveLength(1);
    expect(queued[0].payload).toEqual({ source: 'flow', subjectId: run.id, contactId: c.contactId, nodeKey: 'act' });
    expect(JSON.stringify(queued)).not.toContain('lead@example.com');
  });

  it('a typed message, a tap on a message from before the run, or a tap older than 15 minutes skip email_consent_needs_button_tap', async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    const typed = await chat();
    await tap(typed.conversationId, '2 minutes');
    await message(typed.conversationId, 'customer', '1 minute');
    const before = await chat();
    await tap(before.conversationId, '0 seconds', '31 minutes');
    const campaign = await chat();
    await message(campaign.conversationId, 'customer', '0 seconds', 'shop');
    const old = await chat();
    await tap(old.conversationId, '16 minutes');
    for (const c of [typed, before, campaign, old]) {
      const run = await newRun(c);
      await askedBy(run, 'ask', c.conversationId);
      expect(await step(run)).toEqual(['email_consent_needs_button_tap']);
      expect(await jobs(run.id)).toEqual([]);
    }
  });

  it("only a tap on the step's own consent button counts: a 'No' or other button, or a step without one, queues nothing", async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    const no = await chat();
    await tap(no.conversationId, '1 minute', '20 minutes', 'no');
    const noRun = await newRun(no);
    await askedBy(noRun, 'ask', no.conversationId);
    expect(await step(noRun)).toEqual(['email_consent_needs_button_tap']);
    const yes = await chat();
    await tap(yes.conversationId, '1 minute');
    const yesRun = await newRun(yes);
    await askedBy(yesRun, 'ask', yes.conversationId);
    for (const action of [{ type: 'add_to_email_list' }, { type: 'add_to_email_list', consent_reply_id: '' }])
      expect(await step(yesRun, action)).toEqual(['email_consent_needs_button_tap']);
    for (const run of [noRun, yesRun]) expect(await jobs(run.id)).toEqual([]);
  });

  it("wave 27 review: the tap counts only on the one step that has the consent button", async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    const consent = { type: 'add_to_email_list', consent_reply_id: 'btn_1' };
    // Two steps both use btn_1: a "Yes" on either proves nothing.
    const twice = await chat();
    await tap(twice.conversationId, '1 minute', '20 minutes', 'btn_1');
    const twiceRun = await newRun(twice);
    await askedBy(twiceRun, 'other', twice.conversationId);
    expect(await step(twiceRun, consent, graph(buttons('ask', 'btn_1'), buttons('other', 'btn_1')))).toEqual(['email_consent_needs_button_tap']);
    // btn_1 is only on 'ask', but the tapped message was sent by 'other' (or by no step of this run).
    const elsewhere = await chat();
    await tap(elsewhere.conversationId, '1 minute', '20 minutes', 'btn_1');
    const elsewhereRun = await newRun(elsewhere);
    expect(await step(elsewhereRun, consent, graph(buttons('ask', 'btn_1'), buttons('other', 'btn_2')))).toEqual(['email_consent_needs_button_tap']);
    await askedBy(elsewhereRun, 'other', elsewhere.conversationId);
    expect(await step(elsewhereRun, consent, graph(buttons('ask', 'btn_1'), buttons('other', 'btn_2')))).toEqual(['email_consent_needs_button_tap']);
    // No graph at all proves nothing either.
    expect(await step(elsewhereRun, consent, new Map())).toEqual(['email_consent_needs_button_tap']);
    for (const run of [twiceRun, elsewhereRun]) expect(await jobs(run.id)).toEqual([]);
    // The same tap on the message 'ask' sent counts.
    const right = await chat();
    await tap(right.conversationId, '1 minute', '20 minutes', 'btn_1');
    const rightRun = await newRun(right);
    await askedBy(rightRun, 'ask', right.conversationId);
    expect(await step(rightRun, consent, graph(buttons('ask', 'btn_1'), buttons('other', 'btn_2')))).toEqual([]);
    expect(await jobs(rightRun.id)).toHaveLength(1);
  });

  describe('in an Instagram flow (left-c)', () => {
    const IG_NODES = graph({ node_key: 'ask', node_type: 'send_buttons', config: { text: 'Q', buttons: [{ reply_id: 'yes', title: ' Yes, email me the news ', next_node_key: 'act' }] } });
    const TITLE = 'Yes, email me the ne'; // Instagram cuts a button to 20 characters.
    /** The bot asks `asked` ago (a message no reply can name), then the customer's message arrives `ago`. */
    const said = async (o: { text?: string; replyId?: string | null; ago?: string; asked?: string; askNode?: string } = {}) => {
      const c = await chat();
      const run = await newRun(c);
      await q(`INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,payload,created_at)
        VALUES($1,$2,'message_sent',$3,'{"node_type":"send_buttons"}',now()-$4::interval)`, [a.accountId, run.id, o.askNode ?? 'ask', o.asked ?? '5 minutes']);
      await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_reply_id,created_at)
        VALUES($1,$2,'customer','interactive',$3,$4,$5,now()-$6::interval)`, [a.accountId, c.conversationId, o.text ?? TITLE, `mid.${randomUUID()}`, o.replyId === undefined ? 'yes' : o.replyId, o.ago ?? '1 minute']);
      return { c, run };
    };
    const igStep = async (run: Record<string, unknown>, channel: 'instagram' | 'whatsapp' = 'instagram', nodes = IG_NODES) => (await runActions({
      db: databaseAdmin({ accountId: a.accountId, role: 'owner' }), run: { ...run } as unknown as FlowRunRow, nodeKey: 'act', channel, flowName: 'Leads', interpolate: async (t) => t, nodes },
    [{ type: 'add_to_email_list', consent_reply_id: 'yes' } as FlowAction])).skipped.map((s) => s.reason);

    it('a fresh tap on the consent button queues one push, also when the step is replayed', async () => {
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
      const { run } = await said();
      expect(await igStep(run)).toEqual([]);
      expect(await igStep(run)).toEqual([]);
      expect(await jobs(run.id)).toHaveLength(1);
    });

    it.each([
      ['the same words typed', { replyId: null }],
      ['another button', { replyId: 'no' }],
      ['the same id under another title', { text: 'Yes' }],
      ['a tap from before the question', { ago: '6 minutes' }],
      ['a tap older than 15 minutes', { ago: '16 minutes', asked: '20 minutes' }],
      ['a question sent by another step', { askNode: 'other' }],
    ])('%s proves nothing', async (_name, o) => {
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
      const { run } = await said(o);
      expect(await igStep(run)).toEqual(['email_consent_needs_button_tap']);
      expect(await jobs(run.id)).toEqual([]);
    });

    it('nor do a later message, another chat, a title with a variable or the WhatsApp rule on the same tap', async () => {
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
      const later = await said();
      await message(later.c.conversationId, 'customer', '0 seconds');
      const { run } = await said();
      const variable = graph({ node_key: 'ask', node_type: 'send_buttons', config: { text: 'Q', buttons: [{ reply_id: 'yes', title: 'Yes {{contact.name}}', next_node_key: 'act' }] } });
      expect(await igStep(later.run)).toEqual(['email_consent_needs_button_tap']);
      expect(await igStep({ ...run, conversation_id: (await chat()).conversationId })).toEqual(['email_consent_needs_button_tap']);
      expect(await igStep(run, 'instagram', variable)).toEqual(['email_consent_needs_button_tap']);
      expect(await igStep(run, 'whatsapp')).toEqual(['email_consent_needs_button_tap']);
      expect(await jobs(run.id)).toEqual([]);
    });

    it('another question with the same button in the day before the tap proves nothing; the same question, an older one or another button does not matter', async () => {
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
      const asked = async (conversationId: string, text: string, o: { id?: string; title?: string; ago?: string; kind?: 'cards' } = {}) => {
        const list = [{ id: o.id ?? 'yes', title: o.title ?? ' Yes, email me the news ' }], mid = `mid.${randomUUID()}`;
        await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_payload,created_at)
          VALUES($1,$2,'bot','interactive',$3,$4,$5::jsonb,now()-$6::interval)`, [a.accountId, conversationId, text, mid,
          JSON.stringify(o.kind ? { kind: 'cards', cards: [{ title: text, buttons: list }] } : { kind: 'buttons', body: text, buttons: list }), o.ago ?? '2 hours']);
        return mid;
      };
      const own = async (s: Awaited<ReturnType<typeof said>>) => q(`UPDATE flow_run_events SET payload=payload || jsonb_build_object('whatsapp_message_id',$2::text)
        WHERE flow_run_id=$1`, [s.run.id, await asked(s.c.conversationId, 'Get our news by email?', { ago: '5 minutes' })]);
      for (const o of [{}, { kind: 'cards' as const }, { ago: '4 minutes' }]) {
        const s = await said();
        await own(s);
        await asked(s.c.conversationId, 'Is your order fine?', o);
        expect(await igStep(s.run)).toEqual(['email_consent_needs_button_tap']);
        expect(await jobs(s.run.id)).toEqual([]);
      }
      const s = await said();
      await own(s);
      await asked(s.c.conversationId, 'Get our news by email?');
      await asked(s.c.conversationId, 'Is your order fine?', { ago: '25 hours' });
      await asked(s.c.conversationId, 'Is your order fine?', { id: 'btn_1' });
      await asked(s.c.conversationId, 'Is your order fine?', { title: 'Yes' });
      expect(await igStep(s.run)).toEqual([]);
      expect(await jobs(s.run.id)).toHaveLength(1);
    });

    it('another workspace cannot use the tap, and switched off it skips email_tools_off', async () => {
      vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
      const { run } = await said();
      const foreign = await runActions({ db: databaseAdmin({ accountId: b.accountId, role: 'owner' }), run: { ...run, account_id: b.accountId } as unknown as FlowRunRow,
        nodeKey: 'act', channel: 'instagram', flowName: 'Leads', interpolate: async (t) => t, nodes: IG_NODES }, [{ type: 'add_to_email_list', consent_reply_id: 'yes' } as FlowAction]);
      expect(foreign.skipped.map((s) => s.reason)).toEqual(['email_consent_needs_button_tap']);
      vi.stubEnv('EMAIL_TOOLS_ENABLED', '');
      expect(await igStep(run)).toEqual(['email_tools_off']);
      expect(await q("SELECT 1 FROM jobs WHERE type='email_tools.push' AND payload->>'subjectId'=$1", [run.id])).toEqual([]);
    });
  });

  it('through the engine, without a fresh tap the run skips the step, goes on to the next one and completes; nothing is queued', async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    const c = await chat();
    await message(c.conversationId, 'customer', '1 minute');
    const [{ id: flowId }] = await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,entry_node_id)
      VALUES($1,$2,'Leads','active','manual','start') RETURNING id`, [a.accountId, a.users.owner.userId]);
    const nodes: [string, string, Record<string, unknown>][] = [
      ['start', 'start', { next_node_key: 'email' }],
      ['email', 'actions', { actions: [{ type: 'add_to_email_list', consent_reply_id: 'yes' }], next_node_key: 'after' }],
      ['after', 'actions', { actions: [{ type: 'set_field', target: 'contact_field', key: 'name', value: 'Reached' }], next_node_key: 'done' }],
      ['done', 'end', {}]];
    for (const [key, type, config] of nodes) {
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, flowId, key, type, config]);
    }
    await withJobScope({ accountId: a.accountId, role: 'owner' }, () => startFlowById({ accountId: a.accountId, userId: a.users.owner.userId,
      contactId: c.contactId, conversationId: c.conversationId, flowId, entryLimit: false, message: { kind: 'text', text: '', meta_message_id: `manual.${randomUUID()}` } }));
    const [run] = await q<{ id: string; status: string; end_reason: string | null }>(
      'SELECT id, status, end_reason FROM flow_runs WHERE account_id=$1 AND flow_id=$2', [a.accountId, flowId]);
    expect(run.status).toBe('completed');
    expect(run.end_reason).not.toBe('consent_not_recorded');
    expect((await q<{ name: string }>('SELECT name FROM contacts WHERE id=$1', [c.contactId]))[0].name).toBe('Reached');
    expect(await jobs(run.id)).toEqual([]);
  });

  it('switched off it skips email_tools_off, queues nothing and the run carries on', async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'false');
    const c = await chat();
    await tap(c.conversationId);
    const run = await newRun(c);
    expect(await step(run)).toEqual(['email_tools_off']);
    expect(await jobs(run.id)).toEqual([]);
    expect((await q<{ status: string }>('SELECT status FROM flow_runs WHERE id=$1', [run.id]))[0].status).toBe('active');
  });
});
