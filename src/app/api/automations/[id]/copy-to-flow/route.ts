import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { secretAttributeKeys } from '@/lib/workspace/attributes';
import { rulesIntoFlowsEnabled } from '@/lib/flows/contact-event-start';
import { validateFlowForActivation } from '@/lib/flows/validate';
import type { FlowTriggerType } from '@/lib/flows/types';
import { draftUsesSecrets, ruleToFlowDraft, type FlowDraft } from '@/lib/automations/copy-to-flow';

const t = getT('Api');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class SecretNeedsAdmin extends Error {}

/**
 * The draft's id for one click: the same account, rule and request id always
 * name the same flow, so a retried request finds the draft it made instead of
 * making a second one (no table needed; the flows primary key is the lock).
 */
function copyFlowId(accountId: string, ruleId: string, requestId: string): string {
  const hex = createHash('sha256').update(`rule-copy-to-flow:${accountId}:${ruleId}:${requestId.toLowerCase()}`).digest('hex');
  // Shaped as a version-5-style UUID (name-based), so it passes every uuid check.
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const isUniqueViolation = (err: unknown) => {
  const failure = err as { code?: string; meta?: { code?: string } } | null;
  return failure?.code === 'P2002' || failure?.code === '23505' || failure?.meta?.code === '23505';
};

/**
 * POST /api/automations/[id]/copy-to-flow — V1 P3 row 10b ("Copy to a flow").
 *
 * Builds a DRAFT flow from one of the caller's rules (trigger, config, steps,
 * conditions and waits, by the parity table in src/lib/automations/copy-to-flow.ts)
 * in the rule's channel. The rule stays exactly as it is and keeps running until
 * someone turns it off; nothing is switched automatically.
 *
 * Only while AUTOMATION_RULES_INTO_FLOWS_ENABLED is on (404 otherwise). Agent or
 * above (the role that creates a flow); a draft whose API request step names a
 * secret workspace value needs an admin, as a flow copy does. CSRF and Origin are
 * checked by src/proxy.ts. Another workspace's rule is not found (404).
 *
 * Body: { request_id: uuid } — one per click; a retry with the same id answers
 * 200 with the draft the first request made (replay: true) and writes nothing.
 *
 * Answers 201 { flow, mapped, issues, publish_issues, replay }: `issues` lists what
 * did not map one to one (codes the UI translates); `publish_issues` is the normal
 * publish validator's verdict on the draft (errors keep it from going live).
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!rulesIntoFlowsEnabled()) return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  const { id } = await context.params;

  let caller: AccountContext;
  try {
    caller = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }

  const limit = await checkRateLimit(`automations:copy-to-flow:${caller.userId}`, { limit: 20, windowMs: 60_000 });
  if (!limit.success) return rateLimitResponse(limit);

  let body: { request_id?: unknown };
  try {
    body = (await request.json()) as { request_id?: unknown };
  } catch {
    return NextResponse.json({ error: t('common.invalidJson') }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || typeof body.request_id !== 'string' || !UUID.test(body.request_id)) {
    return NextResponse.json({ error: t('automations.copyToFlowRequestId') }, { status: 400 });
  }
  if (!UUID.test(id)) return NextResponse.json({ error: t('common.notFound') }, { status: 404 });

  const { accountId, userId } = caller;
  const flowId = copyFlowId(accountId, id, body.request_id);
  // Secret workspace values are admin-only (see PUT /api/flows/[id]).
  const secrets = hasMinRole(caller.role, 'admin') ? null : await secretAttributeKeys(accountId);

  type Result = { flow: { id: string; name: string; status: string; channel_scope: string }; draft: FlowDraft; replay: boolean };
  const load = (create: boolean) => withTenant(tenantOf(caller), async (tx): Promise<Result | null> => {
    // The caller's own rule only: another workspace's rule is not found.
    const rule = await tx.automations.findFirst({ where: { id, account_id: accountId } });
    if (!rule) return null;
    const steps = await tx.automation_steps.findMany({
      where: { automation_id: id, account_id: accountId },
      orderBy: { position: 'asc' },
      select: { id: true, parent_step_id: true, branch: true, step_type: true, step_config: true, position: true },
    });
    const draft = ruleToFlowDraft(rule, steps);
    if (secrets?.size && draftUsesSecrets(draft.nodes, secrets)) throw new SecretNeedsAdmin();

    const existing = await tx.flows.findFirst({ where: { id: flowId, account_id: accountId },
      select: { id: true, name: true, status: true, channel_scope: true } });
    if (existing) return { flow: existing, draft, replay: true };
    if (!create) return null;

    const flow = await tx.flows.create({
      data: {
        id: flowId,
        user_id: userId,
        account_id: accountId,
        name: t('automations.copyToFlowName', { name: rule.name }).slice(0, 200),
        description: t('automations.copyToFlowDescription', { name: rule.name }),
        status: 'draft',
        trigger_type: draft.trigger_type,
        trigger_config: draft.trigger_config as Prisma.InputJsonValue,
        entry_node_id: draft.entry_node_id,
        channel_scope: draft.channel_scope,
        test_numbers: [],
      },
      select: { id: true, name: true, status: true, channel_scope: true },
    });
    await tx.flow_nodes.createMany({
      data: draft.nodes.map((n) => ({
        account_id: accountId,
        flow_id: flow.id,
        node_key: n.node_key,
        node_type: n.node_type,
        config: n.config as Prisma.InputJsonValue,
      })),
    });
    return { flow, draft, replay: false };
  });

  let result: Result | null;
  try {
    result = await load(true);
  } catch (err) {
    if (err instanceof SecretNeedsAdmin) return NextResponse.json({ error: t('flows.secretNeedsAdmin') }, { status: 403 });
    // A second request with the same id won the race: answer with the draft it made.
    if (isUniqueViolation(err)) {
      result = await load(false).catch(() => null);
      if (result) return respond(result);
    }
    // Nothing was written: the transaction rolled back. No database or rule text reaches the log.
    console.error('Rule copy to flow failed', err instanceof Error ? err.name : 'unknown');
    return NextResponse.json({ error: t('flows.insertFailed') }, { status: 500 });
  }
  if (!result) return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  return respond(result);
}

function respond({ flow, draft, replay }: { flow: { id: string; name: string; status: string; channel_scope: string }; draft: FlowDraft; replay: boolean }) {
  // The normal publish validator decides whether the draft can go live (an event flow may only
  // send, a WhatsApp date flow needs a template, an empty condition is an error, ...).
  const publish_issues = validateFlowForActivation(
    { name: flow.name, trigger_type: draft.trigger_type as FlowTriggerType, trigger_config: draft.trigger_config,
      entry_node_id: draft.entry_node_id, channel_scope: draft.channel_scope },
    draft.nodes,
  );
  return NextResponse.json(
    { flow, mapped: draft.mapped, issues: draft.issues, publish_issues, replay },
    { status: replay ? 200 : 201 },
  );
}
