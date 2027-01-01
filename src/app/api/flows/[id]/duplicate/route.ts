import { NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { areaRole } from '@/lib/auth/custom-roles';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { hasMinRole } from '@/lib/auth/roles';
import { apiNodeUsesSecrets } from '@/lib/flows/api-request';
import { secretAttributeKeys } from '@/lib/workspace/attributes';
import { parseChannelScope, type ValidationIssue } from '@/lib/flows/validate';
import { copyIssues, triggersForChannel } from '@/lib/flows/copy-to-channel';
import { instagramOrderFlowsEnabled } from '@/lib/flows/instagram-orders-flag';
import { productCardsEnabled } from '@/lib/flows/product-cards-flag';
import { flowStepGatedOff } from '@/lib/flows/extra-steps-flag';
import { isOwnScope } from '@/lib/channels/capabilities';
import { FlowChannelError, flowChannelErrorResponse, ownScopeRefusal, ownScopeSwitchOn } from '@/lib/flows/channel-section';
import { makesDiscountCodes, type FlowTriggerType } from '@/lib/flows/types';

const t = getT('Api');
const FLOW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class SecretNeedsAdmin extends Error {}
class DiscountCodeNeedsAdmin extends Error {}
class WrongChannel extends Error {}
class StepNotEnabled extends Error {}

/**
 * POST /api/flows/[id]/duplicate — copy a flow and its node graph into a
 * new draft owned by the caller's account. Test numbers and run counters are
 * not copied, so the copy never runs until someone tests or activates it.
 *
 * Body (optional): { channel_scope?: 'whatsapp' | 'instagram' } — the copy's
 * channel. Absent, the copy keeps its source's channel; a legacy 'any'
 * source becomes a WhatsApp copy, since no new flow runs on both. Splitting
 * a legacy flow is one copy per channel; the source stays until archived.
 * left-e: a website chat flow is copied only to a website chat flow (400
 * otherwise, and always while WEBCHAT_FLOWS_ENABLED is off).
 *
 * A copy on another channel (P3 row 3) keeps each trigger that channel
 * offers, extra triggers included, and lists the rest in `dropped_triggers`;
 * steps the channel lacks stay in the copy and come back in `issues` as
 * errors, so the draft cannot be published until they are replaced.
 * A05: a flow with a map pin step is not copied while FLOW_EXTRA_STEPS_ENABLED
 * is off (400 step_not_enabled).
 * The flow and all its steps are written in one transaction.
 *
 * Answers 201 { flow, issues, dropped_triggers }.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  let caller: AccountContext;
  try {
    caller = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }

  const raw = await request.text().catch(() => '');
  let body: { channel_scope?: unknown } = {};
  if (raw.trim()) {
    try {
      body = JSON.parse(raw) as { channel_scope?: unknown };
    } catch {
      return NextResponse.json({ error: t('common.invalidJson') }, { status: 400 });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: t('common.invalidJson') }, { status: 400 });
    }
  }
  const target = parseChannelScope(body.channel_scope);
  if (target === null || target === 'any') {
    return NextResponse.json({ error: getT('Flows.channelSection')('anyNotAllowed') }, { status: 400 });
  }
  if (!FLOW_ID.test(id)) return NextResponse.json({ error: t('common.notFound') }, { status: 404 });

  const { accountId, userId } = caller;
  const shopRole = areaRole(caller, 'shop');
  const shopAdmin = !!shopRole && hasMinRole(shopRole, 'admin');
  // Secret workspace values are admin-only (see PUT /api/flows/[id]): a
  // copy would hand a non-admin a new, editable step that sends the secret.
  const secrets = hasMinRole(caller.role, 'admin') ? null : await secretAttributeKeys(accountId);

  try {
    const result = await withTenant(tenantOf(caller), async (tx) => {
      // Another account's flow is not found (404), never copied.
      const flow = await tx.flows.findFirst({ where: { id, account_id: accountId } });
      if (!flow) return null;
      const nodes = await tx.flow_nodes.findMany({
        where: { flow_id: id, account_id: accountId },
        orderBy: { created_at: 'asc' },
      });
      if (secrets?.size && nodes.some((n) => n.node_type === 'api_request' && apiNodeUsesSecrets(n.config as Record<string, unknown>, secrets))) {
        throw new SecretNeedsAdmin();
      }
      // Backlog 341: only admins (with a custom role: of the shop) create coupons, so only they may copy a step that makes discount codes.
      if (!shopAdmin && nodes.some((n) => makesDiscountCodes(n.config))) throw new DiscountCodeNeedsAdmin();

      if (nodes.some((n) => flowStepGatedOff(n.node_type))) throw new StepNotEnabled();

      // The asked-for channel, else the source's; never a new 'any'.
      const source = flow.channel_scope === 'instagram' || isOwnScope(flow.channel_scope) ? flow.channel_scope : 'whatsapp';
      const channel = target ?? source;
      if (isOwnScope(channel) ? channel !== source || !ownScopeSwitchOn(channel) : isOwnScope(source)) throw new WrongChannel();
      if (channel === 'messenger' && await ownScopeRefusal(tx, accountId, channel)) throw new FlowChannelError('channel_disabled', channel);
      const orderTriggers = { instagramOrders: instagramOrderFlowsEnabled(), productCards: productCardsEnabled() };
      // A copy on its own channel keeps every trigger exactly as stored.
      const mapped = channel === flow.channel_scope || isOwnScope(channel) ? null : triggersForChannel(flow, channel, orderTriggers);
      const triggers = mapped ?? { trigger_type: flow.trigger_type, trigger_config: flow.trigger_config,
        extra_triggers: flow.extra_triggers, dropped: [] as FlowTriggerType[] };

      const copy = await tx.flows.create({
        data: {
          user_id: userId,
          account_id: accountId,
          name: t('flows.copyName', { name: flow.name }),
          description: flow.description,
          status: 'draft',
          trigger_type: triggers.trigger_type,
          trigger_config: triggers.trigger_config as Prisma.InputJsonValue,
          extra_triggers: triggers.extra_triggers as Prisma.InputJsonValue,
          entry_node_id: flow.entry_node_id,
          fallback_policy: flow.fallback_policy as Prisma.InputJsonValue,
          channel_scope: channel,
          test_numbers: [],
        },
      });
      if (nodes.length > 0) {
        await tx.flow_nodes.createMany({
          data: nodes.map((n) => ({
            account_id: accountId,
            flow_id: copy.id,
            node_key: n.node_key,
            node_type: n.node_type,
            config: n.config as Prisma.InputJsonValue,
            position_x: n.position_x ?? 0,
            position_y: n.position_y ?? 0,
          })),
        });
      }
      const issues: ValidationIssue[] = mapped && !isOwnScope(channel) ? copyIssues(channel, mapped, nodes, orderTriggers) : [];
      return { flow: copy, issues, dropped_triggers: triggers.dropped };
    });
    if (!result) return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    if (err instanceof DiscountCodeNeedsAdmin) return NextResponse.json({ error: t('flows.discountCodeNeedsAdmin'), code: 'discount_code_needs_admin' }, { status: 403 });
    if (err instanceof FlowChannelError) return flowChannelErrorResponse(err)!;
    if (err instanceof SecretNeedsAdmin) return NextResponse.json({ error: t('flows.secretNeedsAdmin') }, { status: 403 });
    if (err instanceof WrongChannel) return NextResponse.json({ error: getT('Flows.channelSection')('channelInvalid') }, { status: 400 });
    if (err instanceof StepNotEnabled) return NextResponse.json({ error: getT('Validation.flows')('stepNotEnabled'), code: 'step_not_enabled' }, { status: 400 });
    // Nothing was written: the transaction rolled back. No database text reaches the browser.
    console.error('Flow duplicate failed', err instanceof Error ? err.name : 'unknown');
    return NextResponse.json({ error: t('flows.insertFailed') }, { status: 500 });
  }
}
