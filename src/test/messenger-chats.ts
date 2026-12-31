// v2.3-g: a workspace with a Facebook Page, live Messenger flows and customers who write, for the database tests. Meta is the stubbed fetch.
import { randomInt, randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { withTenant } from '@/lib/db/tenant';
import { publishFlow } from '@/lib/flows/versions';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';

export const APP_ID = '1659296118988721';
const digits = () => String(randomInt(1e11, 9e11));
export const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
export const one = async (sql: string, args: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text AS id`, args))[0].id;

/** Both switches on, and nothing the worker does not need (no login configuration). */
export function messengerOn(more: Record<string, string> = {}): void {
  for (const [key, value] of Object.entries({ MESSENGER_ENABLED: 'true', MESSENGER_AUTOMATION_ENABLED: 'true', MESSENGER_HUMAN_AGENT_ENABLED: 'true', META_APP_ID: APP_ID,
    MESSENGER_LOGIN_CONFIG_ID: '', AUTOMATION_RULES_INTO_FLOWS_ENABLED: 'true', ...more })) vi.stubEnv(key, value);
}

export interface Sent { text?: string; quick_replies?: { title: string; payload: string }[]; attachment?: { type: string; payload: Record<string, unknown> } }

/** `sent`: what Meta was asked to send. `meta.answer`: what it says. */
export function stubMeta() {
  const sent: (Sent & { tag?: string })[] = [];
  const meta: { answer: () => Response | Promise<Response>; before?: () => Promise<unknown> } = { answer: () => new Response(JSON.stringify({ message_id: `m_out_${randomUUID()}` })) };
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/messages')) throw new Error('unexpected call');
    const body = JSON.parse(String(init?.body));
    sent.push({ ...body.message, ...(body.tag ? { tag: body.tag } : {}) });
    return meta.answer();
  }));
  return { sent, meta };
}

export const newPage = (a: TenantFixture, pageId = digits()) =>
  one("INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes,status) VALUES($1,$2,'Shop',$3,ARRAY['pages_messaging'],'active')", [a.accountId, pageId, encrypt('EAAG-test-only')]);

export async function newCustomer(a: TenantFixture, page: string, psid = digits()) {
  const user = a.users.owner.userId;
  const contact = await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha')", [a.accountId, user]);
  await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,messenger_page_id,external_id) VALUES($1,$2,'messenger',$3,$4)", [a.accountId, contact, page, psid]);
  const chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id) VALUES($1,$2,$3,'messenger',$4)", [a.accountId, user, contact, page]);
  return { contact, chat, psid };
}
export type Customer = Awaited<ReturnType<typeof newCustomer>>;

/** The customer writes (or taps, with `tap`), and the job of their message runs. */
export async function customerSays(a: TenantFixture, c: Customer, text: string, more: { tap?: string; first?: boolean; created?: boolean; contentType?: string; mediaUrl?: string } = {}) {
  const mid = `m_in_${randomUUID()}`, type = more.contentType ?? (more.tap ? 'interactive' : 'text');
  const message = await one(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_reply_id,media_url)
    VALUES($1,$2,'customer',$3,$4,$5,$6,$7)`, [a.accountId, c.chat, type, text, mid, more.tap ?? null, more.mediaUrl ?? null]);
  const job = { kind: 'message', channel: 'messenger', accountId: a.accountId, userId: a.users.owner.userId, contactId: c.contact, conversationId: c.chat, messageId: message,
    metaMessageId: mid, contentType: type, contentText: text, interactiveReplyId: more.tap ?? null, isFirstInboundMessage: more.first === true,
    wasConversationCreated: false, wasContactCreated: more.created === true } as Parameters<typeof processInboundActions>[0];
  await processInboundActions(job);
  return { message, mid, again: () => processInboundActions(job) };
}

/** A live flow: the steps in order of `nodes` (`start` goes to the first), each `[type, config]` by its key. */
export async function liveFlow(a: TenantFixture, trigger: [string, Record<string, unknown>], nodes: Record<string, [string, Record<string, unknown>]>, scope = 'messenger',
  caps: Parameters<typeof publishFlow>[1]['caps'] = {}) {
  const flow = await one("INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES($1,$2,'Flow',$3,$4,'start',$5)",
    [a.accountId, a.users.owner.userId, trigger[0], JSON.stringify(trigger[1]), scope]);
  const all = { start: ['start', { next_node_key: Object.keys(nodes)[0] }], ...nodes } as typeof nodes;
  for (const [key, [type, config]] of Object.entries(all))
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, flow, key, type, JSON.stringify(config)]);
  await withTenant(a.context, (tx) => publishFlow(tx, { accountId: a.accountId, flowId: flow, userId: a.users.owner.userId, role: 'owner', caps }));
  return flow;
}

export const runs = (chat: string) => q<{ id: string; status: string; end_reason: string | null; current_node_key: string | null }>(
  'SELECT id::text AS id, status, end_reason, current_node_key FROM flow_runs WHERE conversation_id=$1 ORDER BY started_at, id', [chat]);
export const intents = (accountId: string) => q<{ status: string }>("SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%:flow%' ORDER BY created_at", [accountId]);
export const setPlan = (accountId: string, messenger: boolean) => q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
  VALUES($1,$2,'{}','test','t@example.invalid') ON CONFLICT(account_id) DO UPDATE SET features=EXCLUDED.features`, [accountId, JSON.stringify({ messenger })]);
