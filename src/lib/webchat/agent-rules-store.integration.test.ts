// v1.5-j on PostgreSQL: website chat page rules (widget_agent_rules) and the page agent pick.
//   - Rules round trip in order; two pages of one visit pick two agents (the reused visit records its newest page).
//   - Deleting an agent keeps its rule (agent_id NULL) and the pick falls back; a page on a domain no longer allowed,
//     AI replies off or the widget off never applies a rule.
//   - Switch off: no rule is read and last_page_url is never written.
//   - Plan, ownership and widget checks; tenancy and RLS (app and worker roles, member writes, worker writes); the audit
//     row holds field names and a count only.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { dataError } from '@/lib/data/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { pickAgent } from '@/lib/ai/agents';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import type { AgentRule } from './agent-rules';
import { listRuleAgentsTx, loadAgentRulesTx, pageAgentIdTx, replaceAgentRules } from './agent-rules-store';
import { ingestWebchatMessage, listVisitorMessages, openSession } from './ingest';
import { parsePageUrl } from './page-url';
import { visitorTokenHash } from './visitor-token';
import { WebchatError } from './widgets';

const databases = fixtureDatabaseUrls();
const pool = () => fixtureOwnerPool();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await pool().query(sql, values)).rows as T[];

let a: TenantFixture, b: TenantFixture;
let widgetA = '', widgetB = '', agentDefault = '', agentPricing = '', agentSupport = '', agentB = '';

const ctx = (t: TenantFixture, role: 'owner' | 'admin' | 'agent' | 'viewer' = 'admin'): TenantContext => t.users[role].context;
const who = (t: TenantFixture) => ({ accountId: t.accountId, userId: t.users.admin.userId });
const worker = <T>(t: TenantFixture, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: t.accountId }, fn, getWorkerPrisma());
const code = (p: Promise<unknown>) => p.then(() => 'ok', (error: unknown) =>
  error instanceof WebchatError ? error.code : error instanceof PlanLimitError ? 'plan_limit' : dataError(error).code ?? 'error');
const rule = (over: Partial<AgentRule>): AgentRule => ({ pattern: '/x', agent_id: null, greeting: null, starters: [], ...over });
const page = (path: string, host = 'shop.example.com') => parsePageUrl(`https://${host}${path}?utm_source=t`)!;

async function override(t: TenantFixture, features: Record<string, boolean>) {
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, $2::jsonb, '{}'::jsonb, 'page agents test', 'ops@bodhinox.test')
    ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId, JSON.stringify(features)]);
}
const widget = async (t: TenantFixture) => (await q<{ id: string }>(`INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings)
  VALUES($1,$2,$3,$4,'{"ai_replies":true}'::jsonb) RETURNING id`, [t.accountId, `Site ${randomBytes(3).toString('hex')}`,
  `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com']]))[0].id;
const agent = async (t: TenantFixture, name: string, position: number, channels = ['whatsapp', 'instagram', 'webchat']) =>
  (await q<{ id: string }>(`INSERT INTO ai_agents(account_id,name,role,instructions,channels,enabled,is_default,position)
    VALUES($1,$2,'general','x',$3,true,$4,$5) RETURNING id::text AS id`, [t.accountId, name, channels, position === 0, position]))[0].id;

/** A visitor on `path` who writes once (a contact and a conversation), and the conversation id. */
async function visit(t: TenantFixture, widgetId: string, path: string) {
  const token = (await openSession({ accountId: t.accountId, widgetId, tokenHash: null, page: page(path), referrerHost: null })).visitorToken!;
  const tokenHash = visitorTokenHash(token);
  await ingestWebchatMessage({ accountId: t.accountId, widgetId, tokenHash, clientMessageId: crypto.randomUUID(), text: 'hello' });
  const [conv] = await q<{ id: string }>(`SELECT c.id::text AS id FROM conversations c JOIN web_visitors v ON v.account_id=c.account_id
    AND v.contact_id=c.contact_id AND v.web_widget_id=c.web_widget_id WHERE v.token_hash=$1`, [tokenHash]);
  return { tokenHash, conversationId: conv.id };
}
const pageAgent = (t: TenantFixture, conversationId: string) => worker(t, (tx) => pageAgentIdTx(tx, t.accountId, conversationId));
const picked = async (t: TenantFixture, conversationId: string) => {
  const result = await pickAgent(t.accountId, 'webchat', conversationId);
  return result.kind === 'agent' ? result.agent.id : result.kind;
};

describe.skipIf(!databases)('website chat page agents on PostgreSQL (v1.5-j)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'pageagents' }) as { a: TenantFixture; b: TenantFixture });
    await override(a, { web_chat: true, ai_assistant: true });
    await override(b, { web_chat: true, ai_assistant: false });
    widgetA = await widget(a);
    widgetB = await widget(b);
    agentDefault = await agent(a, 'Default', 0);
    agentPricing = await agent(a, 'Pricing', 1);
    agentSupport = await agent(a, 'Support', 2);
    agentB = await agent(b, 'Other', 0);
  });
  beforeEach(() => { vi.stubEnv('WEBCHAT_ENABLED', 'true'); vi.stubEnv('WEBCHAT_AI_ENABLED', 'true'); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (databases) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[a?.accountId, b?.accountId].filter(Boolean)]).catch(() => undefined);
      await cleanupTenants([a?.accountId, b?.accountId].filter(Boolean) as string[]);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('round-trips the rules in order, replaces them whole, and audits field names and a count only', async () => {
    const rules = [rule({ pattern: '/pricing*', agent_id: agentPricing, greeting: 'Plans and prices', starters: ['Which plan?'] }),
      rule({ pattern: '/support*', agent_id: agentSupport }), rule({ pattern: '*', greeting: 'Hello there' })];
    const saved = await withTenant(ctx(a), (tx) => replaceAgentRules(tx, who(a), widgetA, rules));
    expect(saved.rules).toEqual(rules);
    expect(await withTenant(ctx(a, 'viewer'), (tx) => loadAgentRulesTx(tx, a.accountId, widgetA))).toEqual(rules);
    const agents = await withTenant(ctx(a), (tx) => listRuleAgentsTx(tx, a.accountId));
    expect(agents.map((x) => x.id)).toEqual([agentDefault, agentPricing, agentSupport]);
    expect(agents.every((x) => x.webchat)).toBe(true);
    const [audit] = await q<{ metadata: unknown }>(`SELECT metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2
      AND action='webchat.widget_updated' ORDER BY created_at DESC LIMIT 1`, [a.accountId, widgetA]);
    expect(audit.metadata).toEqual({ fields: ['agent_rules'], count: 3 });
    expect(JSON.stringify(audit.metadata)).not.toMatch(/pricing|Hello|Which/);
    await withTenant(ctx(a), (tx) => replaceAgentRules(tx, who(a), widgetA, rules.slice(0, 2)));
    expect((await q('SELECT position FROM widget_agent_rules WHERE web_widget_id=$1 ORDER BY position', [widgetA])).length).toBe(2);
  });

  it('gives two pages of one visit two agents, from the newest page of the reused visit', async () => {
    const { tokenHash, conversationId } = await visit(a, widgetA, '/pricing/team');
    expect(await pageAgent(a, conversationId)).toBe(agentPricing);
    expect(await picked(a, conversationId)).toBe(agentPricing);
    await openSession({ accountId: a.accountId, widgetId: widgetA, tokenHash, page: page('/support/faq'), referrerHost: null });
    const [session] = await q<{ page_url: string; last_page_url: string }>(`SELECT page_url, last_page_url FROM web_chat_sessions s
      JOIN web_visitors v ON v.id=s.web_visitor_id WHERE v.token_hash=$1`, [tokenHash]);
    expect(session).toEqual({ page_url: 'https://shop.example.com/pricing/team', last_page_url: 'https://shop.example.com/support/faq' });
    expect(await picked(a, conversationId)).toBe(agentSupport);
    // A page no rule covers: the usual pick.
    await openSession({ accountId: a.accountId, widgetId: widgetA, tokenHash, page: page('/about'), referrerHost: null });
    expect(await pageAgent(a, conversationId)).toBeNull();
    expect(await picked(a, conversationId)).toBe(agentDefault);
  });

  it('falls back when the agent is deleted, the domain is no longer allowed, AI replies or the widget are off', async () => {
    const own = await widget(a);
    const victim = await agent(a, 'Temp', 3);
    await withTenant(ctx(a), (tx) => replaceAgentRules(tx, who(a), own, [rule({ pattern: '/deals*', agent_id: victim, greeting: 'Deals!' })]));
    const { conversationId } = await visit(a, own, '/deals');
    expect(await picked(a, conversationId)).toBe(victim);
    await q('DELETE FROM ai_agents WHERE id=$1', [victim]);
    expect(await withTenant(ctx(a), (tx) => loadAgentRulesTx(tx, a.accountId, own))).toEqual([rule({ pattern: '/deals*', greeting: 'Deals!' })]);
    expect(await pageAgent(a, conversationId)).toBeNull();
    expect(await picked(a, conversationId)).toBe(agentDefault);

    await withTenant(ctx(a), (tx) => replaceAgentRules(tx, who(a), own, [rule({ pattern: '/deals*', agent_id: agentSupport })]));
    expect(await pageAgent(a, conversationId)).toBe(agentSupport);
    await q("UPDATE web_widgets SET allowed_domains='{other.example.com}' WHERE id=$1", [own]);
    expect(await pageAgent(a, conversationId)).toBeNull();
    await q("UPDATE web_widgets SET allowed_domains='{shop.example.com}', settings='{\"ai_replies\":false}' WHERE id=$1", [own]);
    expect(await pageAgent(a, conversationId)).toBeNull();
    await q("UPDATE web_widgets SET settings='{\"ai_replies\":true}', enabled=false WHERE id=$1", [own]);
    expect(await pageAgent(a, conversationId)).toBeNull();
    await q('UPDATE web_widgets SET enabled=true WHERE id=$1', [own]);
    expect(await pageAgent(a, conversationId)).toBe(agentSupport);
  });

  it('with WEBCHAT_AI_ENABLED unset reads no rule and never writes last_page_url', async () => {
    const { tokenHash, conversationId } = await visit(a, widgetA, '/pricing');
    vi.stubEnv('WEBCHAT_AI_ENABLED', '');
    expect(await pageAgent(a, conversationId)).toBeNull();
    expect(await picked(a, conversationId)).toBe(agentDefault);
    await openSession({ accountId: a.accountId, widgetId: widgetA, tokenHash, page: page('/support'), referrerHost: null });
    const [session] = await q<{ last_page_url: string | null }>(`SELECT last_page_url FROM web_chat_sessions s
      JOIN web_visitors v ON v.id=s.web_visitor_id WHERE v.token_hash=$1`, [tokenHash]);
    expect(session.last_page_url).toBeNull();
  });

  it('marks the AI\'s replies to the visitor (ai: true) only while the switch is on, never a person\'s', async () => {
    const { tokenHash, conversationId } = await visit(a, widgetA, '/pricing');
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,ai_generated,message_id)
      VALUES($1,$2,'bot','text','From the AI','sent',true,$3),($1,$2,'agent','text','From a person','sent',false,$4)`,
    [a.accountId, conversationId, `ai:${conversationId}`, `team:${conversationId}`]);
    const [{ public_key: key }] = await q<{ public_key: string }>('SELECT public_key FROM web_widgets WHERE id=$1', [widgetA]);
    const list = () => listVisitorMessages({ accountId: a.accountId, widgetId: widgetA, tokenHash, after: null, key });
    const on = await list();
    expect(on.find((m) => m.text === 'From the AI')?.ai).toBe(true);
    expect(on.find((m) => m.text === 'From a person')).not.toHaveProperty('ai');
    expect(on.find((m) => m.text === 'hello')).not.toHaveProperty('ai');
    vi.stubEnv('WEBCHAT_AI_ENABLED', '');
    expect((await list()).some((m) => 'ai' in m)).toBe(false);
  });

  it('refuses another workspace\'s agent, a missing or deleted widget, and rules without the plan\'s AI replies', async () => {
    expect(await code(withTenant(ctx(a), (tx) => replaceAgentRules(tx, who(a), widgetA, [rule({ agent_id: agentB })])))).toBe('invalid_request');
    expect(await code(withTenant(ctx(a), (tx) => replaceAgentRules(tx, who(a), widgetB, [])))).toBe('not_found');
    const gone = await widget(a);
    await q('UPDATE web_widgets SET deleted_at=now() WHERE id=$1', [gone]);
    expect(await code(withTenant(ctx(a), (tx) => replaceAgentRules(tx, who(a), gone, [])))).toBe('not_found');
    expect(await code(withTenant(ctx(b), (tx) => replaceAgentRules(tx, who(b), widgetB, [rule({ greeting: 'x' })])))).toBe('plan_limit');
    expect(await code(withTenant(ctx(b), (tx) => replaceAgentRules(tx, who(b), widgetB, [])))).toBe('ok');
  });

  it('[TEN-01] keeps rules inside their workspace: reads, member writes and worker writes are refused by RLS and grants', async () => {
    await q(`INSERT INTO widget_agent_rules(account_id,web_widget_id,position,pattern,greeting) VALUES($1,$2,9,'/b-only','B secret')`, [b.accountId, widgetB]);
    const readA = (c: TenantContext) => withTenant(c, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM widget_agent_rules
      WHERE web_widget_id=${widgetB}::uuid`);
    expect((await readA(ctx(a)))[0].n).toBe(0);
    expect((await worker(a, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM widget_agent_rules
      WHERE web_widget_id=${widgetB}::uuid`))[0].n).toBe(0);
    expect(await withTenant(ctx(a), (tx) => loadAgentRulesTx(tx, b.accountId, widgetB))).toEqual([]);
    // A's admin cannot write a row for B, nor point a rule at B's widget.
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`INSERT INTO widget_agent_rules(account_id,web_widget_id,position,pattern)
      VALUES(${b.accountId}::uuid,${widgetB}::uuid,8,'/x')`))).not.toBe('ok');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`INSERT INTO widget_agent_rules(account_id,web_widget_id,position,pattern)
      VALUES(${a.accountId}::uuid,${widgetB}::uuid,8,'/x')`))).not.toBe('ok');
    expect(await code(withTenant(ctx(a), (tx) => tx.$executeRaw`DELETE FROM widget_agent_rules WHERE web_widget_id=${widgetB}::uuid`))).toBe('ok');
    expect((await q('SELECT 1 FROM widget_agent_rules WHERE web_widget_id=$1', [widgetB])).length).toBe(1);
    // A member (agent role) and the worker cannot write A's own rules.
    expect(await code(withTenant(ctx(a, 'agent'), (tx) => replaceAgentRules(tx, { accountId: a.accountId, userId: a.users.agent.userId }, widgetA, [])))).not.toBe('ok');
    expect(await code(worker(a, (tx) => tx.$executeRaw`INSERT INTO widget_agent_rules(account_id,web_widget_id,position,pattern)
      VALUES(${a.accountId}::uuid,${widgetA}::uuid,7,'/w')`))).not.toBe('ok');
    expect(await code(worker(a, (tx) => tx.$executeRaw`DELETE FROM widget_agent_rules WHERE account_id=${a.accountId}::uuid`))).not.toBe('ok');
    expect((await q('SELECT count(*)::int AS n FROM widget_agent_rules WHERE web_widget_id=$1', [widgetA]))[0]).toEqual({ n: 2 });
  });
});
