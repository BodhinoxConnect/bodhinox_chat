// /api/webchat/widgets/[id]/agent-rules — a website chat widget's page rules (v1.5-j). Admins and owners only.
//   GET  200 { rules: [{ pattern, agent_id, greeting, starters }], agents: [{ id, name, webchat }] } (rules in the order
//        they are tried; agents are the workspace's AI agents, webchat = it answers website chats).
//   PUT  { rules: [...] } -> 200 { rules }. Replaces the whole list. Needs Origin + CSRF (and src/proxy.ts), the admin role
//        and the adminAction rate limit. At most 10 rules, each exactly { pattern, agent_id, greeting, starters }: pattern is
//        a page path with up to five '*' (never a regular expression), patterns are unique; agent_id is one of this
//        workspace's agents or null (the usual agent); greeting 0..300 characters; at most 4 starters of 1..80 characters;
//        a rule with no agent, greeting or starters is refused. A non-empty list needs the ai_assistant feature.
//        Audited as the field name and a count only.
//   400 invalid_request; 402 plan_limit; 403 not an admin or no Origin/CSRF; 404 not_found (a malformed id, a deleted
//   widget or another workspace's widget); 429 rate limited.
// 404 { error: 'Not found' } on every method while WEBCHAT_ENABLED or WEBCHAT_AI_ENABLED is off.
import { withTenant } from '@/lib/db/tenant';
import { parseAgentRulesInput } from '@/lib/webchat/agent-rules';
import { listRuleAgentsTx, loadAgentRulesTx, replaceAgentRules } from '@/lib/webchat/agent-rules-store';
import { webchatAiEnabled, webchatEnabled } from '@/lib/webchat/config';
import { forgetWidgetGate } from '@/lib/webchat/public-config';
import { WebchatError } from '@/lib/webchat/widgets';
import { admin, isUuid, json, off, readJson, routeError, tenantOf } from '../../../_lib/route';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    if (!webchatEnabled() || !webchatAiEnabled()) return off();
    const session = await admin(request, false, 'read');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    const body = await withTenant(tenantOf(session), async (tx) => {
      const [widget] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM web_widgets
        WHERE account_id=${session.accountId}::uuid AND id=${id}::uuid AND deleted_at IS NULL`;
      if (!widget) throw new WebchatError('not_found');
      return { rules: await loadAgentRulesTx(tx, session.accountId, id), agents: await listRuleAgentsTx(tx, session.accountId) };
    });
    return json(body);
  } catch (error) {
    return routeError(error);
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    if (!webchatEnabled() || !webchatAiEnabled()) return off();
    const session = await admin(request, true, 'update');
    if (session instanceof Response) return session;
    const { id } = await params;
    if (!isUuid(id)) throw new WebchatError('not_found');
    const rules = parseAgentRulesInput(await readJson(request));
    if (!rules) throw new WebchatError('invalid_request');
    const result = await withTenant(tenantOf(session), (tx) =>
      replaceAgentRules(tx, { accountId: session.accountId, userId: session.userId }, id, rules));
    forgetWidgetGate(result.publicKey);
    return json({ rules: result.rules });
  } catch (error) {
    return routeError(error);
  }
}
