// Backlog 179 on PostgreSQL through the real flow engine, trigger and rules: which form a run's "Create ticket" takes, also after a Date
// question and in a flow another flow or a rule started. Only Meta's HTTP call is a fake.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ fail: false }));
vi.mock('./core', async (load) => {
  const real = await load<typeof import('./core')>();
  return { ...real, createTicket: async (...args: Parameters<typeof real.createTicket>) => {
    if (h.fail) throw new Error('connection reset');
    return real.createTicket(...args);
  } };
});
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { addDays, DATE_REPLY_IDS, todayIn } from '@/lib/flows/date-answer';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import type { ParsedInbound } from '@/lib/flows/types';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { DATE_PICKER_FIELD, DATE_PICKER_KIND, dateCalendarDefinition } from '@/lib/whatsapp/forms/date-calendar';
import { createFormSession } from '@/lib/whatsapp/forms/sessions';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const id = async (sql: string, values: unknown[] = []) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;
const seed = String(Date.now()).slice(-8);
type Node = [key: string, type: string, config: Record<string, unknown>];
type Person = { contact: string; chat: string };
const TICKET = { type: 'create_ticket', subject: 'Repair request', priority: 'high' };
const actions = (key: string, list: object[], next = ''): Node => [key, 'actions', { actions: list, next_node_key: next }];
let a: TenantFixture, b: TenantFixture, number = '', form = '', other = '', n = 0;

describe.skipIf(!fixtureDatabaseUrls())('"Create ticket" through the flow engine (backlog 179)', { timeout: 120_000 }, () => {
  const A = () => a.accountId, user = () => a.users.owner.userId;
  const inA = <T>(work: () => Promise<T>) => withJobScope({ accountId: A(), role: 'owner' }, work);

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'b179e' }));
    number = await id(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) VALUES($1,$2,$3,'waba-179',$4,'connected',false)`,
      [A(), user(), `pn-179-${seed}`, encrypt('token-test')]);
    const makeForm = (name: string, definition: object, kind: string | null = null) => id(`INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,status,meta_flow_id,whatsapp_config_id,waba_id,system_kind)
      VALUES($1,$2,$3,'OTHER',$4::jsonb,'published',$5,$6,'waba-179',$7)`, [A(), user(), name, JSON.stringify(definition), `mf-${name}-${seed}`, number, kind]);
    const screens = { version: 1, screens: [{ id: 'MAIN', title: 'T', button_label: 'Send', fields: [{ id: 'what', type: 'short_text', label: 'What broke' }] }] };
    form = await makeForm('Repair', screens);
    other = await makeForm('Address', screens);
    await makeForm('Calendar', dateCalendarDefinition(), DATE_PICKER_KIND);
  }, 120_000);
  beforeEach(async () => {
    h.fail = false;
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    vi.stubEnv('FLOW_TICKET_STEP_ENABLED', 'true');
    vi.stubGlobal('fetch', async () => Response.json({ messages: [{ id: `wamid.out.${randomUUID()}` }] }));
    // A test's flows and rules stop listening, so the next one's messages meet only its own.
    await q("UPDATE flows SET status='archived' WHERE account_id=$1", [A()]);
    await q('UPDATE automations SET is_active=false WHERE account_id=$1', [A()]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A()]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  /** A live flow; `trigger` is a keyword, or the id of the form whose submission starts it (null: any form). */
  const flow = async (trigger: { word: string } | { form: string | null } | null, nodes: Node[]) => {
    const type = !trigger ? 'manual' : 'word' in trigger ? 'keyword' : 'form_submitted';
    const config = JSON.stringify(!trigger ? {} : 'word' in trigger ? { keywords: [trigger.word] } : trigger.form ? { form_id: trigger.form } : {});
    const all: Node[] = [['start', 'start', { next_node_key: nodes[0][0] }], ...nodes];
    const flowId = await id(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES($1,$2,'Repairs',$3,$4,'start','whatsapp')`, [A(), user(), type, config]);
    for (const [key, kind, cfg] of all) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A(), flowId, key, kind, JSON.stringify(cfg)]);
    const version = await id(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by) VALUES($1,$2,1,$3,$4,'start','{}','whatsapp',$5,$6)`,
      [A(), flowId, type, config, JSON.stringify(all.map(([node_key, node_type, cfg]) => ({ node_key, node_type, config: cfg }))), user()]);
    await q("UPDATE flows SET status='active',published_version_id=$2 WHERE id=$1", [flowId, version]);
    return flowId;
  };
  const askForm = (formId: string, next: string): Node => ['ask', 'send_form', { form_id: formId, body: 'Tell us', cta: 'Open', var_key: 'answers', next_node_key: next }];
  const person = async (): Promise<Person> => {
    const contact = await id('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)', [A(), user(), 'Asha', `+9178${seed.slice(-5)}${String(++n).padStart(3, '0')}`]);
    const chat = await id("INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id) VALUES($1,$2,$3,'whatsapp',$4)", [A(), user(), contact, number]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text','hi',$3)", [A(), chat, `in.${randomUUID()}`]);
    return { contact, chat };
  };
  const inbound = (p: Person, message: Record<string, unknown>) => inA(() => dispatchInboundToFlows({ accountId: A(), userId: user(), contactId: p.contact, conversationId: p.chat,
    isFirstInboundMessage: false, message: { meta_message_id: `wamid.in.${randomUUID()}`, ...message } as ParsedInbound }));
  const say = (p: Person, text: string) => inbound(p, { kind: 'text', text });
  /** The customer submits the form sent last (or the given one): stored, then the waiting run, then the form.submitted event, as in the worker. */
  const submit = async (p: Person, answers: Record<string, string> = { what: 'The lamp' }, token?: string) => {
    const [session] = await q<{ flow_token: string }>('SELECT flow_token FROM whatsapp_form_sessions WHERE contact_id=$1 ORDER BY created_at DESC LIMIT 1', [p.contact]);
    const wamid = `wamid.${randomUUID()}`;
    const { messageId } = await ingestInboundMessage({ accountId: A(), userId: user(), contactId: p.contact, conversationId: p.chat, metaMessageId: wamid,
      contentType: 'interactive', contentText: '[Form]', mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(),
      wasContactCreated: false, wasConversationCreated: false, formReply: { flowToken: token ?? session.flow_token, answers } });
    const [{ sent }] = await q<{ sent: Record<string, unknown> }>("SELECT interactive_payload->'form' AS sent FROM messages WHERE id=$1", [messageId]);
    await inbound(p, { kind: 'form', summary: '[Form]', ...sent, meta_message_id: wamid });
    const [{ id: response }] = await q<{ id: string }>('SELECT id::text FROM whatsapp_form_responses WHERE account_id=$1 AND message_id=$2', [A(), wamid]);
    const [event] = await q<{ id: string }>("SELECT id::text FROM domain_events WHERE account_id=$1 AND type='form.submitted' AND subject_id=$2", [A(), response]);
    await inA(() => handleEventDispatchJob(A(), { eventId: event.id }));
    return { messageId, response };
  };
  /** A form a member sent from the chat: no run is behind it. */
  const sentByTeam = async (p: Person, formId: string) => (await withTenant({ accountId: A(), role: 'owner' }, (tx) => createFormSession(tx,
    { accountId: A(), formId, contactId: p.contact, conversationId: p.chat, flowRunId: null, nodeKey: null, ttlHours: 24 }), getWorkerPrisma())).flowToken;
  const runsOf = (flowId: string, p: Person) => q<{ id: string; status: string; vars: Record<string, unknown> }>('SELECT id::text,status,vars FROM flow_runs WHERE flow_id=$1 AND contact_id=$2 ORDER BY started_at', [flowId, p.contact]);
  const errorsOf = async (flowId: string, p: Person) => (await q<{ payload: unknown }>(`SELECT e.payload FROM flow_run_events e JOIN flow_runs r ON r.id=e.flow_run_id
    WHERE r.flow_id=$1 AND r.contact_id=$2 AND e.event_type='error' ORDER BY e.created_at`, [flowId, p.contact])).map((row) => row.payload);
  const linked = async (p: Person) => (await q<{ message_id: string | null }>('SELECT message_id::text FROM tickets WHERE contact_id=$1 ORDER BY number', [p.contact])).map((row) => row.message_id);
  const EXISTS = { reason: 'action_ticket_exists', action: 'create_ticket', index: 0 };

  it('a Date question after the form: one ticket, linked to the form and not to the calendar; a second flow on the form opens none', async () => {
    const p = await person(), word = `date${seed}`;
    const first = await flow({ word }, [askForm(form, 'day'),
      ['day', 'collect_input', { prompt_text: 'Which day?', var_key: 'day', validation: 'date', date_calendar: true, next_node_key: 'act' }], actions('act', [TICKET])]);
    await say(p, word);
    const sent = await submit(p);
    await inbound(p, { kind: 'interactive_reply', reply_id: DATE_REPLY_IDS.pick, reply_title: 'Pick a date' });
    expect(await q('SELECT 1 FROM whatsapp_form_sessions WHERE contact_id=$1', [p.contact])).toHaveLength(2);
    const calendar = await submit(p, { [DATE_PICKER_FIELD]: addDays(todayIn('Asia/Kolkata'), 1) });
    expect(calendar.messageId).not.toBe(sent.messageId);
    expect(await runsOf(first, p)).toMatchObject([{ status: 'completed' }]);
    expect(await linked(p)).toEqual([sent.messageId]);
    // The same sent form once more, now that a second flow listens to it.
    const second = await flow({ form }, [actions('act', [TICKET])]);
    const again = await submit(p, { what: 'The lamp' }, (await q<{ flow_token: string }>('SELECT flow_token FROM whatsapp_form_sessions WHERE contact_id=$1 ORDER BY created_at LIMIT 1', [p.contact]))[0].flow_token);
    expect(await runsOf(second, p)).toMatchObject([{ status: 'completed', vars: { event_response_id: again.response } }]);
    expect(await errorsOf(second, p)).toEqual([EXISTS]);
    expect(await linked(p)).toEqual([sent.messageId]);
  });

  it('a calendar starts "any form" flows and rules, which open no ticket for it; with a form of their own, or without any, they do', async () => {
    const p = await person(), word = `day${seed}`;
    const plain = await flow({ form: null }, [actions('act', [TICKET])]), byRule = await flow(null, [actions('act', [TICKET])]);
    const rule = await id(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel) VALUES($1,$2,'Any form','form_submitted','{}',true,'whatsapp')`, [A(), user()]);
    await q("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'start_flow',$3,0)", [A(), rule, JSON.stringify({ flow_id: byRule })]);
    await flow({ word }, [['day', 'collect_input', { prompt_text: 'Which day?', var_key: 'day', validation: 'date', date_calendar: true, next_node_key: 'end' }], ['end', 'end', {}]]);
    await say(p, word);
    await inbound(p, { kind: 'interactive_reply', reply_id: DATE_REPLY_IDS.pick, reply_title: 'Pick a date' });
    const [{ flow_token: token }] = await q<{ flow_token: string }>('SELECT flow_token FROM whatsapp_form_sessions WHERE contact_id=$1', [p.contact]);
    const CALENDAR = { reason: 'action_ticket_calendar', action: 'create_ticket', index: 0 };
    for (const [times, day] of [[1, 1], [2, 2]]) {
      const { response } = await submit(p, { [DATE_PICKER_FIELD]: addDays(todayIn('Asia/Kolkata'), day) }, token);
      for (const flowId of [plain, byRule]) {
        const runs = await runsOf(flowId, p);
        expect(runs).toHaveLength(times);
        expect(runs[times - 1]).toMatchObject({ status: 'completed', vars: { event_response_id: response } });
        expect(await errorsOf(flowId, p)).toEqual(Array(times).fill(CALENDAR));
      }
    }
    expect(await linked(p)).toEqual([]);
    // A real form opens its one ticket in both, and a run without any form its own.
    const sent = await submit(p, undefined, await sentByTeam(p, form));
    expect(await linked(p)).toEqual([sent.messageId]);
    await flow({ word: `none${seed}` }, [actions('act', [TICKET])]);
    await say(p, `none${seed}`);
    expect(await linked(p)).toEqual([sent.messageId, null]);
  });

  it('a calendar that starts an "any form" flow, which starts another: no ticket there either, and a real form that came since still opens one', async () => {
    const p = await person(), word = `chain${seed}`;
    const last = await flow(null, [actions('act', [TICKET])]);
    const middle = await flow(null, [actions('act', [{ type: 'start_flow', flow_id: last }])]);
    const first = await flow({ form: null }, [actions('act', [{ type: 'start_flow', flow_id: middle }])]);
    await flow({ word }, [['day', 'collect_input', { prompt_text: 'Which day?', var_key: 'day', validation: 'date', date_calendar: true, next_node_key: 'end' }], ['end', 'end', {}]]);
    await say(p, word);
    await inbound(p, { kind: 'interactive_reply', reply_id: DATE_REPLY_IDS.pick, reply_title: 'Pick a date' });
    const calendar = await submit(p, { [DATE_PICKER_FIELD]: addDays(todayIn('Asia/Kolkata'), 1) });
    for (const flowId of [first, middle, last]) expect(await runsOf(flowId, p)).toMatchObject([{ status: 'completed', vars: { event_response_id: calendar.response } }]);
    expect(await errorsOf(last, p)).toEqual([{ reason: 'action_ticket_calendar', action: 'create_ticket', index: 0 }]);
    expect(await linked(p)).toEqual([]);
    const sent = await submit(p, undefined, await sentByTeam(p, form));
    expect((await runsOf(last, p))[1]).toMatchObject({ status: 'completed', vars: { event_response_id: sent.response } });
    expect(await linked(p)).toEqual([sent.messageId]);
  });

  it('"Start another automation": the started flow has the form, so both flows together open one ticket', async () => {
    const p = await person(), word = `start${seed}`;
    const child = await flow(null, [actions('act', [TICKET])]);
    const parent = await flow({ word }, [askForm(form, 'act'), actions('act', [TICKET, { type: 'start_flow', flow_id: child }])]);
    await say(p, word);
    const sent = await submit(p);
    expect(await runsOf(parent, p)).toMatchObject([{ status: 'completed' }]);
    expect(await runsOf(child, p)).toMatchObject([{ status: 'completed', vars: { event_response_id: sent.response } }]);
    expect(await errorsOf(child, p)).toEqual([EXISTS]);
    expect(await linked(p)).toEqual([sent.messageId]);
  });

  it('"Connect flow": the next flow has the form the first one sent, not the one that started it', async () => {
    const p = await person();
    const next = await flow(null, [actions('act', [TICKET])]);
    const started = await flow({ form }, [askForm(other, 'go'), ['go', 'connect_flow', { flow_id: next }]]);
    const x = await submit(p, undefined, await sentByTeam(p, form));
    expect(await runsOf(started, p)).toMatchObject([{ status: 'active', vars: { event_response_id: x.response } }]);
    const y = await submit(p, { what: 'Main street' });
    expect(await runsOf(next, p)).toMatchObject([{ status: 'completed', vars: { event_response_id: y.response } }]);
    expect(await linked(p)).toEqual([y.messageId]);
  });

  it('a rule on "form submitted" that starts a flow, beside a flow with the same trigger: one ticket, linked to the form', async () => {
    const p = await person();
    const byRule = await flow(null, [actions('act', [TICKET])]), byTrigger = await flow({ form }, [actions('act', [TICKET])]);
    const rule = await id(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel) VALUES($1,$2,'Form','form_submitted',$3,true,'whatsapp')`, [A(), user(), JSON.stringify({ form_id: form })]);
    await q("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'start_flow',$3,0)", [A(), rule, JSON.stringify({ flow_id: byRule })]);
    const sent = await submit(p, undefined, await sentByTeam(p, form));
    for (const flowId of [byRule, byTrigger]) expect(await runsOf(flowId, p)).toMatchObject([{ status: 'completed', vars: { event_response_id: sent.response } }]);
    expect(await errorsOf(byTrigger, p)).toEqual([EXISTS]);
    expect(await linked(p)).toEqual([sent.messageId]);
  });

  it('switch off: nothing is handed on, and the run names the skipped ticket', async () => {
    vi.stubEnv('FLOW_TICKET_STEP_ENABLED', '');
    const p = await person(), word = `off${seed}`;
    const child = await flow(null, [actions('act', [TICKET])]);
    await flow({ word }, [askForm(form, 'act'), actions('act', [{ type: 'start_flow', flow_id: child }])]);
    await say(p, word);
    await submit(p);
    const [run] = await runsOf(child, p);
    expect(run).toMatchObject({ status: 'completed' });
    expect(run.vars).not.toHaveProperty('event_response_id');
    expect(await errorsOf(child, p)).toEqual([{ reason: 'action_ticket_off', action: 'create_ticket', index: 0 }]);
    expect(await linked(p)).toEqual([]);
  });

  it('a ticket that fails is named in the run, which does not go on as if it was opened', async () => {
    const p = await person(), word = `fail${seed}`;
    const flowId = await flow({ word }, [askForm(form, 'act'), actions('act', [TICKET])]);
    await say(p, word);
    h.fail = true;
    await submit(p);
    expect((await errorsOf(flowId, p))[0]).toEqual({ reason: 'action_ticket_failed', action: 'create_ticket', index: 0 });
    expect(await runsOf(flowId, p)).toMatchObject([{ status: 'failed' }]);
    expect(await linked(p)).toEqual([]);
  });
});
