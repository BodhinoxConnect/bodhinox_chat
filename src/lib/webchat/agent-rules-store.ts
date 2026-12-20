// V1.5 website chat AI part 2 (v1.5-j): widget_agent_rules on the server. Every function runs inside the caller's
// withTenant transaction and filters by account_id; RLS (forced) lets admins write and members and the worker read.
// The account and the widget always come from the session, the widget key or the conversation row, never from the
// browser. Audits hold field names and a count only: never patterns, greetings, starters or page addresses.
import { Prisma } from '@prisma/client';
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { pickPageRule, type AgentRule } from './agent-rules';
import { webchatAiEnabled } from './config';
import { WebchatError } from './widgets';

/** A widget's rules in the order they are tried. */
export async function loadAgentRulesTx(tx: TenantTransaction, accountId: string, widgetId: string): Promise<AgentRule[]> {
  const rows = await tx.$queryRaw<{ pattern: string; agent_id: string | null; greeting: string | null; starters: string[] | null }[]>`
    SELECT pattern, agent_id::text AS agent_id, greeting, starters FROM widget_agent_rules
    WHERE account_id=${accountId}::uuid AND web_widget_id=${widgetId}::uuid ORDER BY position`;
  return rows.map((row) => ({ pattern: row.pattern, agent_id: row.agent_id, greeting: row.greeting, starters: row.starters ?? [] }));
}

/** The workspace's agents a rule may pick, and whether each answers website chats. */
export async function listRuleAgentsTx(tx: TenantTransaction, accountId: string): Promise<{ id: string; name: string; webchat: boolean }[]> {
  return tx.$queryRaw<{ id: string; name: string; webchat: boolean }[]>`
    SELECT id::text AS id, name, 'webchat' = ANY(channels) AS webchat FROM ai_agents
    WHERE account_id=${accountId}::uuid ORDER BY position, created_at, id`;
}

/**
 * Replaces a widget's rules (admin, app client). The widget is locked first; a non-empty list needs the plan's AI
 * replies (402), and every agent must be this workspace's (400 invalid_request).
 */
export async function replaceAgentRules(tx: TenantTransaction, ctx: { accountId: string; userId: string }, widgetId: string,
  rules: AgentRule[]): Promise<{ rules: AgentRule[]; publicKey: string }> {
  const [widget] = await tx.$queryRaw<{ public_key: string }[]>`SELECT public_key FROM web_widgets
    WHERE account_id=${ctx.accountId}::uuid AND id=${widgetId}::uuid AND deleted_at IS NULL FOR UPDATE`;
  if (!widget) throw new WebchatError('not_found');
  const entitlements = await getEntitlements(tx, ctx.accountId);
  assertFeature(entitlements, 'web_chat');
  if (rules.length) assertFeature(entitlements, 'ai_assistant');
  const agentIds = [...new Set(rules.map((rule) => rule.agent_id).filter((id): id is string => id !== null))];
  if (agentIds.length) {
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_agents
      WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${agentIds}::uuid[])`;
    if (n !== agentIds.length) throw new WebchatError('invalid_request');
  }
  await tx.$executeRaw`DELETE FROM widget_agent_rules WHERE account_id=${ctx.accountId}::uuid AND web_widget_id=${widgetId}::uuid`;
  for (const [position, rule] of rules.entries()) {
    await tx.$executeRaw`INSERT INTO widget_agent_rules(account_id, web_widget_id, position, pattern, agent_id, greeting, starters, created_by)
      VALUES(${ctx.accountId}::uuid, ${widgetId}::uuid, ${position}::smallint, ${rule.pattern}, ${rule.agent_id}::uuid, ${rule.greeting},
        ${rule.starters}::text[], ${ctx.userId}::uuid)`;
  }
  await tx.$executeRaw(Prisma.sql`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, 'webchat.widget_updated', ${widgetId},
      ${JSON.stringify({ fields: ['agent_rules'], count: rules.length })}::jsonb)`);
  return { rules, publicKey: widget.public_key };
}

/**
 * The agent a website chat's page rule picks (worker or app transaction), or null: the switch is off, the conversation
 * is not a web chat of a live widget with AI replies on, no rule matches the visitor's newest page, the page's host is no
 * longer allowed, or the rule names no agent. Eligibility (enabled, website chat channel, hours) is the caller's.
 */
export async function pageAgentIdTx(tx: TenantTransaction, accountId: string, conversationId: string): Promise<string | null> {
  if (!webchatAiEnabled()) return null;
  const [row] = await tx.$queryRaw<{ widget_id: string; allowed_domains: string[] | null; ai_replies: boolean | null; page_url: string | null }[]>`
    SELECT w.id::text AS widget_id, w.allowed_domains, (w.settings->>'ai_replies')='true' AS ai_replies, page.page_url
    FROM conversations c
    JOIN web_widgets w ON w.account_id=c.account_id AND w.id=c.web_widget_id AND w.enabled AND w.deleted_at IS NULL
    LEFT JOIN LATERAL (
      SELECT COALESCE(s.last_page_url, s.page_url) AS page_url FROM web_chat_sessions s
      WHERE s.account_id=c.account_id AND s.web_visitor_id IN (
        SELECT v.id FROM web_visitors v WHERE v.account_id=c.account_id AND v.contact_id=c.contact_id AND v.web_widget_id=c.web_widget_id)
      ORDER BY s.last_seen_at DESC LIMIT 1) page ON true
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='webchat'`;
  if (!row || row.ai_replies !== true) return null;
  const rules = await loadAgentRulesTx(tx, accountId, row.widget_id);
  return pickPageRule(rules, row.page_url, row.allowed_domains ?? [])?.agent_id ?? null;
}
