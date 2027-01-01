import { NextResponse } from 'next/server';
import { createClient } from '@/lib/data/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { areaRole } from '@/lib/auth/custom-roles';
import { consentStatusV2Enabled } from '@/lib/contacts/consent-status-flag';
import { commentPublishContext } from '@/lib/instagram/comment-publish';
import { igAdCommentsEnabled } from '@/lib/instagram/config';
import { instagramOrderFlowsEnabled } from '@/lib/flows/instagram-orders-flag';
import { productCardsEnabled } from '@/lib/flows/product-cards-flag';
import { flowSendFailurePathEnabled } from '@/lib/flows/send-failure-flag';
import { oneTimeCodesEnabled } from '@/lib/flows/one-time-code-config';
import { flowTicketStepEnabled } from '@/lib/customer-tickets/flag';
import { flowDateDaysBeforeEnabled } from '@/lib/flows/date-days-before';
import { productPicksEnabled } from '@/lib/commerce/product-picks-config';
import { flowEntryLimitEnabled, flowExtraStepsEnabled, flowStepGatedOff, flowStepOptionsEnabled, instagramRefExtrasEnabled } from '@/lib/flows/extra-steps-flag';
import { FLOW_ENTRY_LIMIT_MAX_HOURS, validEntryLimit } from '@/lib/flows/fallback';
import { flowPhoneCanvasEnabled } from '@/lib/flows/phone-canvas-flag';
import { parseChannelScope, validateFlowForActivation } from '@/lib/flows/validate';
import { CANVAS_NOTE_LIMITS, FLOW_TRIGGER_LIMITS, IG_TEST_USERNAME, makesDiscountCodes, type CanvasNote, type FlowRow, type FlowNodeRow, type FlowTriggerConfig, type FlowTriggerType } from '@/lib/flows/types';
import { getT } from '@/lib/i18n/translate';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { apiNodeUsesSecrets, canonicalJson } from '@/lib/flows/api-request';
import { secretAttributeKeys } from '@/lib/workspace/attributes';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { gateWithinLimit } from '@/lib/billing/limits';
import { requirePermission } from '@/lib/auth/permissions';
import { FlowVersionError, lockAccountPublishing, readPublishState, saveDraft, smsTemplatesFor, type DraftPatch, type VersionNode } from '@/lib/flows/versions';
import { addsFallbackWhileOff, flowFallbackIssues } from '@/lib/flows/fallback-step';
import { flowVersionErrorResponse, requireFlowMutation } from '@/lib/flows/version-http';
import { normalizeTestUsername } from '@/lib/flows/triggers';
import { keepToFill, withToFill } from '@/lib/flows/to-fill';
import { sendFallbackEnabled } from '@/lib/fallback/flag';
import { smsCampaignsEnabled } from '@/lib/sms/config';
import { flowTriggerGatedOff } from '@/lib/flows/contact-event-start';
import { assertScopeChangeAllowed, FlowChannelError, flowChannelErrorResponse, ownScopeSwitchOn, scopeChangeAllowed } from '@/lib/flows/channel-section';
import { isOwnScope } from '@/lib/channels/capabilities';

const t = getT('Api');

const MAX_TEST_NUMBERS = 3;

/**
 * Stage 5: Instagram test usernames, stored lowercase without @ (1–30 of
 * [a-z0-9._], up to 3, de-duplicated), or null when the list is invalid.
 */
function parseTestUsernames(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.some((n) => typeof n !== 'string')) return null;
  const names = [...new Set((raw as string[]).map((n) => normalizeTestUsername(n)))];
  return names.length <= FLOW_TRIGGER_LIMITS.testUsernames && names.every((n) => IG_TEST_USERNAME.test(n)) ? names : null;
}

/**
 * Stage 5: the stored shape of extra triggers (array of { trigger_type, config },
 * at most FLOW_TRIGGER_LIMITS.extraTriggers, 64 KB). Which triggers may combine
 * is a publish rule (validate.ts), so a draft can hold work in progress.
 */
function parseExtraTriggers(raw: unknown): FlowTriggerConfig[] | null {
  if (!Array.isArray(raw) || raw.length > FLOW_TRIGGER_LIMITS.extraTriggers) return null;
  const ok = raw.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as Record<string, unknown>).trigger_type === 'string'
    && (entry as Record<string, unknown>).config !== null && typeof (entry as Record<string, unknown>).config === 'object'
    && !Array.isArray((entry as Record<string, unknown>).config));
  if (!ok || JSON.stringify(raw).length > FLOW_TRIGGER_LIMITS.extraTriggersChars) return null;
  return raw.map((entry) => ({ trigger_type: (entry as FlowTriggerConfig).trigger_type, config: (entry as FlowTriggerConfig).config }) as FlowTriggerConfig);
}

/**
 * Stage 5: canvas notes ({ id, text, x, y }; at most 30, text up to 1000 characters, ids unique),
 * or null when the list is invalid. Notes never run, so only their shape is checked.
 */
function parseCanvasNotes(raw: unknown): CanvasNote[] | null {
  if (!Array.isArray(raw) || raw.length > CANVAS_NOTE_LIMITS.notes) return null;
  const notes: CanvasNote[] = [];
  for (const entry of raw) {
    const n = entry as Partial<CanvasNote> | null;
    if (!n || typeof n !== 'object' || typeof n.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(n.id)
      || typeof n.text !== 'string' || n.text.length > CANVAS_NOTE_LIMITS.chars
      || typeof n.x !== 'number' || !Number.isFinite(n.x) || typeof n.y !== 'number' || !Number.isFinite(n.y)) return null;
    notes.push({ id: n.id, text: n.text, x: Math.round(n.x), y: Math.round(n.y) });
  }
  return new Set(notes.map((n) => n.id)).size === notes.length && JSON.stringify(notes).length <= 65_536 ? notes : null;
}

/** An ISO time the editor last loaded or saved the draft at, or null when malformed. */
function parseBaseUpdatedAt(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length <= 40 && Number.isFinite(Date.parse(raw)) ? new Date(raw).toISOString() : null;
}

/** Digits-only, de-duplicated test numbers (8–15 digits each), or null when the list is invalid. */
function parseTestNumbers(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const numbers = [...new Set(raw.map((n) => (typeof n === 'string' ? n.replace(/\D/g, '') : '')))];
  return numbers.length <= MAX_TEST_NUMBERS && numbers.every((n) => n.length >= 8 && n.length <= 15) ? numbers : null;
}

/** Deployment switches the builder reads at run time; nothing is added while they are off. */
const builderSwitches = () => ({
  ...(flowSendFailurePathEnabled() ? { send_failure_path: true } : {}),
  ...(flowPhoneCanvasEnabled() ? { phone_canvas: true } : {}),
  ...(oneTimeCodesEnabled() ? { one_time_codes: true } : {}),
  ...(flowTicketStepEnabled() ? { ticket_step: true } : {}),
  ...(flowExtraStepsEnabled() ? { extra_steps: true } : {}),
  ...(flowEntryLimitEnabled() ? { entry_limit: true } : {}),
  ...(flowStepOptionsEnabled() ? { step_options: true } : {}),
  ...(instagramRefExtrasEnabled() ? { ref_extras: true } : {}),
  ...(productPicksEnabled() ? { product_picks: true } : {}),
  ...(sendFallbackEnabled() ? { backup_sms: true } : {}),
});

/**
 * GET   /api/flows/[id]  — fetch one flow with its draft nodes, plus
 *                          { published_version, draft_hash,
 *                          has_unpublished_changes } (Phase 12).
 * PUT   /api/flows/[id]  — replace name/trigger/entry/fallback + the
 *                          full draft node graph, in one transaction
 *                          (flow row first, so a publish never sees half
 *                          a save). A published flow's runs keep their
 *                          version: the draft goes live only through
 *                          /activate (publish), which validates it then.
 * DELETE /api/flows/[id] — hard delete (RLS+CASCADE clean up nodes,
 *                          versions, runs, events). A flow that was ever
 *                          published must be archived first, with no runs
 *                          in progress (409 useArchive).
 *
 * PUT and DELETE also pass the Origin/CSRF check (requireFlowMutation).
 * Stage 5: PUT takes `extra_triggers` (Instagram flows; checked on publish),
 * `test_usernames` (Instagram drafts; like test numbers they start the draft
 * running, so they need 'flows.publish', a plan slot and a valid draft) and
 * `base_updated_at` (the draft the editor last saw: when the stored draft is
 * newer the save is refused with 409 draft_changed and nothing is written;
 * omitted, the save goes through as before).
 *
 * v1.3-f: GET and PUT add `send_failure_path: true` while
 * FLOW_SEND_FAILURE_PATH_ENABLED is on, so the builder offers the Failed path.
 * A05: and `extra_steps: true` while FLOW_EXTRA_STEPS_ENABLED is on; off, PUT refuses a new map pin step (400
 * step_not_enabled) and keeps the ones the draft already has.
 * v2.3-d: and `backup_sms: true` while SEND_FALLBACK_ENABLED is on: a send_template step may keep `config.fallback_rule`. Off, PUT refuses a new or
 * changed one (400 fallback_off) and keeps the one the draft already has.
 * A05: and `entry_limit: true` while FLOW_ENTRY_LIMIT_ENABLED is on. A wrong `fallback_policy.entry_limit` is refused
 * (400 entry_limit_invalid) whatever the switch says.
 * A06: and `step_options: true` while FLOW_STEP_OPTIONS_ENABLED is on (7 to 12 paths, the contact's own time zone).
 * A06: and `ref_extras: true` while INSTAGRAM_REF_EXTRAS_ENABLED is on (QR code and data of ref links).
 * Backlog 357: and `product_picks: true` while PRODUCT_PICKS_ENABLED is on (the recommended product as a variable).
 * A06: a field that a flow file could not bring over is marked in the config it is in (`to_fill`, src/lib/flows/to-fill.ts). The mark stays until
 * the field has a value or the body says `to_fill: { "<field>": false }`; leaving it out changes nothing. Going live is refused while one is open.
 * v2.2-c: and `phone_canvas: true` while FLOW_PHONE_CANVAS_ENABLED is on (the canvas on a phone).
 *
 * All three require a signed-in caller who owns the flow. Flows is in
 * soft-GA — the beta gate that previously 404'd non-beta accounts is
 * gone; the "Beta" label in the UI is the only remaining signal.
 */

async function requireOwnership(flowId: string): Promise<
  | {
      ok: true;
      userId: string;
      db: Awaited<ReturnType<typeof createClient>>;
    }
  | { ok: false; status: number; body: { error: string } }
> {
  const db = await createClient();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) {
    return {
      ok: false,
      status: 401,
      body: { error: t('common.unauthorized') },
    };
  }
  // RLS scopes this to the caller — a flow owned by another user
  // returns null (404 below).
  const { data: flow } = await db
    .from('flows')
    .select('id')
    .eq('id', flowId)
    .maybeSingle();
  if (!flow) {
    return { ok: false, status: 404, body: { error: t('common.notFound') } };
  }
  return { ok: true, userId: user.id, db };
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const guard = await requireOwnership(id).catch(toErrorResponse);
  if (guard instanceof Response) return guard;
  if (!guard.ok) return NextResponse.json(guard.body, { status: guard.status });
  const { db } = guard;

  const [{ data: flow }, { data: nodes }] = await Promise.all([
    db.from('flows').select('*').eq('id', id).maybeSingle(),
    db
      .from('flow_nodes')
      .select('*')
      .eq('flow_id', id)
      .order('created_at', { ascending: true }),
  ]);
  if (!flow) {
    return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  }
  try {
    const ctx = await requireRole('viewer');
    const state = await withTenant(tenantOf(ctx), (tx) => readPublishState(tx, ctx.accountId, id));
    return NextResponse.json({ flow, nodes: nodes ?? [], ...state, ...builderSwitches() });
  } catch (err) {
    return flowVersionErrorResponse(err);
  }
}

interface PutBody {
  name?: string;
  description?: string | null;
  trigger_type?: FlowTriggerType;
  trigger_config?: Record<string, unknown>;
  entry_node_id?: string | null;
  fallback_policy?: Record<string, unknown>;
  /**
   * The flow's channel (Phase 11, Stage 1): 'whatsapp' | 'instagram'. A legacy
   * 'any' flow may keep 'any'; nothing else may take it. A published flow's
   * channel is fixed (409 channel_locked); a never-published draft may move.
   */
  channel_scope?: unknown;
  /** Up to 3 numbers a draft runs for; stored as digits. */
  test_numbers?: string[];
  /** Stage 5: up to 3 Instagram usernames a draft runs for. */
  test_usernames?: unknown;
  /** Stage 5: further triggers (Instagram flows). */
  extra_triggers?: unknown;
  /** Stage 5: sticky notes on the canvas. */
  canvas_notes?: unknown;
  /** Stage 5 autosave: the draft marker (draft_saved_at, else updated_at) as the editor last saw it. */
  base_updated_at?: unknown;
  nodes?: Array<{
    node_key: string;
    node_type: string;
    config: Record<string, unknown>;
    position_x?: number;
    position_y?: number;
  }>;
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  // Use the authenticated tenant client; role and RLS both apply.
  let ctx: Awaited<ReturnType<typeof requireRole>>;
  let role: AccountRole;
  let accountId: string;
  try {
    // A live session, the Origin/CSRF check and role >= agent.
    ctx = await requireFlowMutation(request);
    ({ role, accountId } = ctx);
  } catch (err) {
    return toErrorResponse(err);
  }

  const guard = await requireOwnership(id);
  if (!guard.ok) return NextResponse.json(guard.body, { status: guard.status });

  const body = (await request.json().catch(() => null)) as PutBody | null;
  if (!body) {
    return NextResponse.json(
      { error: t('common.invalidJson') },
      { status: 400 }
    );
  }
  if (body.name !== undefined && !body.name.trim()) {
    return NextResponse.json({ error: t('flows.nameEmpty') }, { status: 400 });
  }
  const testNumbers = body.test_numbers === undefined ? undefined : parseTestNumbers(body.test_numbers);
  if (testNumbers === null) {
    return NextResponse.json({ error: t('flows.testNumbersInvalid', { max: MAX_TEST_NUMBERS }) }, { status: 400 });
  }
  const testUsernames = body.test_usernames === undefined ? undefined : parseTestUsernames(body.test_usernames);
  if (testUsernames === null) {
    return NextResponse.json({ error: getT('Flows.testUsernames')('invalid') }, { status: 400 });
  }
  const extraTriggers = body.extra_triggers === undefined ? undefined : parseExtraTriggers(body.extra_triggers);
  if (extraTriggers === null) {
    return NextResponse.json({ error: getT('Flows.multiTrigger')('limitReached', { max: FLOW_TRIGGER_LIMITS.extraTriggers + 1 }) }, { status: 400 });
  }
  const canvasNotes = body.canvas_notes === undefined ? undefined : parseCanvasNotes(body.canvas_notes);
  if (canvasNotes === null) return NextResponse.json({ error: t('common.invalidJson') }, { status: 400 });
  // A05: how often one person may enter; the key is left out when there is no limit.
  if (body.fallback_policy?.entry_limit !== undefined && !validEntryLimit(body.fallback_policy.entry_limit)) {
    return NextResponse.json({ error: getT('Validation.flows')('entryLimitInvalid', { days: FLOW_ENTRY_LIMIT_MAX_HOURS / 24 }), code: 'entry_limit_invalid' }, { status: 400 });
  }
  const baseUpdatedAt = body.base_updated_at === undefined || body.base_updated_at === null ? undefined : parseBaseUpdatedAt(body.base_updated_at);
  if (baseUpdatedAt === null) return NextResponse.json({ error: t('common.invalidJson') }, { status: 400 });

  const admin = guard.db;
  // Secret workspace values are admin-only. A non-admin may keep an admin's
  // API step that uses one, but not add or change one: that step could send
  // the secret anywhere.
  // Backlog 341: the same rule for a step that makes discount codes, because only admins create coupons (with a custom role: of the shop).
  const shopRole = areaRole(ctx, 'shop');
  const isAdmin = hasMinRole(role, 'admin');
  const shopAdmin = !!shopRole && hasMinRole(shopRole, 'admin');
  if (body.nodes !== undefined && !(isAdmin && shopAdmin)) {
    const secrets = isAdmin ? null : await secretAttributeKeys(accountId);
    const discounts = !shopAdmin && body.nodes.some((n) => makesDiscountCodes(n.config));
    if (secrets?.size || discounts) {
      const { data: before, error: beforeError } = await admin.from('flow_nodes').select('node_key,config').eq('flow_id', id);
      if (beforeError) return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
      // A mark "still to fill in" is not part of what the step does.
      const print = (n: { node_key: string; config: unknown }) => JSON.stringify([n.node_key, canonicalJson(withToFill((n.config ?? {}) as object, {}))]);
      const kept = new Set((before ?? []).map(print));
      const changed = !!secrets && body.nodes.some((n) => n.node_type === 'api_request' && apiNodeUsesSecrets(n.config, secrets) && !kept.has(print(n)));
      if (changed) return NextResponse.json({ error: t('flows.secretNeedsAdmin') }, { status: 403 });
      if (discounts && body.nodes.some((n) => makesDiscountCodes(n.config) && !kept.has(print(n))))
        return NextResponse.json({ error: t('flows.discountCodeNeedsAdmin'), code: 'discount_code_needs_admin' }, { status: 403 });
    }
  }
  const { data: current, error: readError } = await admin.from('flows').select('*').eq('id', id).maybeSingle();
  if (readError) return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
  const currentScope = (current as FlowRow | null)?.channel_scope ?? 'whatsapp';
  // v2.3-g: while Messenger automation is off its flows can be read, paused, archived and deleted, not changed.
  if (currentScope === 'messenger' && !ownScopeSwitchOn('messenger')) return flowChannelErrorResponse(new FlowChannelError('channel_disabled', 'messenger'))!;
  const channelScope = parseChannelScope(body.channel_scope, currentScope);
  if (channelScope === null) {
    return NextResponse.json({ error: getT('Flows.channelSection')('anyNotAllowed') }, { status: 400 });
  }
  // Checked again under the row lock in the save transaction below.
  if (channelScope !== undefined && !scopeChangeAllowed(currentScope, channelScope, (current as FlowRow | null)?.published_version_id)) {
    return flowChannelErrorResponse(new FlowChannelError('channel_locked', currentScope === 'any' ? null : currentScope))!;
  }
  // Test usernames are Instagram's (WhatsApp drafts keep test numbers).
  if (testUsernames?.length && (channelScope ?? currentScope) !== 'instagram') {
    return NextResponse.json({ error: getT('Flows.testUsernames')('invalid') }, { status: 400 });
  }
  // left-e, v2.3-g: a website visitor or a Messenger person has no number to test with; such a draft never runs.
  if (testNumbers?.length && isOwnScope(currentScope)) {
    return NextResponse.json({ error: t('flows.testNumbersInvalid', { max: MAX_TEST_NUMBERS }) }, { status: 400 });
  }
  // A published flow (Phase 12) runs its version, so editing its draft changes nothing live:
  // validation and 'flows.publish' apply when it is published. An active flow not yet
  // versioned (deploy-window straggler) still runs its draft, so it keeps the old rules.
  const draftIsLive = (current as FlowRow | null)?.status === 'active' && !(current as FlowRow | null)?.published_version_id;
  // P3 row 10a: switching to a Rules-into-Flows trigger only while AUTOMATION_RULES_INTO_FLOWS_ENABLED is on.
  if (body.trigger_type !== undefined && body.trigger_type !== (current as FlowRow | null)?.trigger_type && flowTriggerGatedOff(body.trigger_type)) {
    return NextResponse.json({ error: t('flows.triggerNotEnabled'), code: 'trigger_not_enabled' }, { status: 400 });
  }
  // A05: a step that is not available yet cannot be added; one the draft already has may stay (a live flow keeps it).
  const gatedSteps = Array.isArray(body.nodes) ? body.nodes.filter((n) => flowStepGatedOff(n?.node_type)) : [];
  if (gatedSteps.length) {
    const { data: before, error: beforeError } = await admin.from('flow_nodes').select('node_key,node_type').eq('flow_id', id);
    if (beforeError) return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
    if (gatedSteps.some((n) => !(before ?? []).some((b: { node_key: string; node_type: string }) => b.node_key === n.node_key && b.node_type === n.node_type))) {
      return NextResponse.json({ error: getT('Validation.flows')('stepNotEnabled'), code: 'step_not_enabled' }, { status: 400 });
    }
  }
  // v2.3-d: the same for the backup SMS of a template step: none can be added while it is switched off.
  if (Array.isArray(body.nodes) && !sendFallbackEnabled() && body.nodes.some((n) => n?.config?.fallback_rule != null)) {
    const { data: before, error: beforeError } = await admin.from('flow_nodes').select('node_key,node_type,config').eq('flow_id', id);
    if (beforeError) return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
    if (addsFallbackWhileOff(body.nodes, before ?? [])) {
      return NextResponse.json({ error: getT('Validation.flows')('settingNotEnabled'), code: 'fallback_off' }, { status: 400 });
    }
  }
  // New test numbers start a draft running on real phones: that publishes flow behaviour
  // too, so it needs 'flows.publish' like /activate.
  const storedNumbers = (current as FlowRow | null)?.test_numbers ?? [];
  const storedUsernames = (current as FlowRow | null)?.test_usernames ?? [];
  const changes = (next: string[] | undefined, stored: string[]) => !!next?.length &&
    (next.length !== stored.length || next.some((n) => !stored.includes(n)));
  // Stage 5: test usernames start an Instagram draft running for real accounts, like test numbers.
  const startsOrChangesTesting = changes(testNumbers, storedNumbers) || changes(testUsernames, storedUsernames);
  if (draftIsLive || startsOrChangesTesting) {
    try {
      await requirePermission(tenantOf(ctx), 'flows.publish');
    } catch (err) {
      return toErrorResponse(err);
    }
  }
  // A draft with test numbers runs for real customers' phones too, so it must be as valid as a live flow.
  const testing = (current as FlowRow | null)?.status === 'draft' &&
    ((testNumbers ?? storedNumbers).length > 0 || (testUsernames ?? storedUsernames).length > 0);
  if (draftIsLive || testing) {
    const existing = await admin.from('flow_nodes').select('*').eq('flow_id', id);
    if (existing.error) return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
    const flow = current as FlowRow;
    const stored = (existing.data ?? []) as FlowNodeRow[];
    // As it will be stored: a field a flow file left open stays open unless this save fills it in or confirms it (A06).
    const next = keepToFill({ ...flow, nodes: stored }, { trigger_type: body.trigger_type, trigger_config: body.trigger_config, extra_triggers: extraTriggers, fallback_policy: body.fallback_policy }, body.nodes);
    const liveNodes = (next.nodes ?? stored) as FlowNodeRow[];
    const [smsTemplates, backupIssues, comments] = await withTenant(tenantOf(ctx), async (tx) => [await smsTemplatesFor(tx, ctx.accountId, liveNodes),
      await flowFallbackIssues(tx, ctx.accountId, liveNodes, hasMinRole(role, 'admin')), await commentPublishContext(tx, ctx.accountId)] as const);
    const issues = validateFlowForActivation({
      name: body.name !== undefined ? body.name.trim() : flow.name,
      trigger_type: body.trigger_type ?? flow.trigger_type,
      trigger_config: next.patch.trigger_config ?? { ...flow.trigger_config },
      extra_triggers: next.patch.extra_triggers ?? flow.extra_triggers ?? [],
      entry_node_id: body.entry_node_id !== undefined ? body.entry_node_id : flow.entry_node_id,
      fallback_policy: next.patch.fallback_policy ?? flow.fallback_policy,
      channel_scope: channelScope ?? flow.channel_scope,
      id,
    }, liveNodes, { consentV2: consentStatusV2Enabled(), oneTimeCodes: oneTimeCodesEnabled(), ticketStep: flowTicketStepEnabled(), dateDaysBefore: flowDateDaysBeforeEnabled(), sendFailurePath: flowSendFailurePathEnabled(), adComments: igAdCommentsEnabled(), instagramOrders: instagramOrderFlowsEnabled(), productCards: productCardsEnabled(), comments, extraSteps: flowExtraStepsEnabled(), stepOptions: flowStepOptionsEnabled(), smsSteps: smsCampaignsEnabled(), smsTemplates, smsNeedsStopLink: !hasMinRole(role, 'admin') });
    issues.push(...backupIssues);
    if (issues.some((issue) => issue.severity === 'error')) {
      return NextResponse.json({ error: t('flows.cannotSaveActive'), issues }, { status: 422 });
    }
  }

  // The body may not include `nodes` (a header-only save for editing the
  // trigger config without touching the graph): the node list is then kept.
  const patch: DraftPatch = {};
  if (body.name !== undefined) patch.name = body.name.trim();
  if (body.description !== undefined) patch.description = body.description;
  if (body.trigger_type !== undefined) patch.trigger_type = body.trigger_type;
  if (body.trigger_config !== undefined) patch.trigger_config = body.trigger_config;
  if (body.entry_node_id !== undefined) patch.entry_node_id = body.entry_node_id;
  if (body.fallback_policy !== undefined) patch.fallback_policy = body.fallback_policy;
  if (testNumbers !== undefined) patch.test_numbers = testNumbers;
  if (channelScope !== undefined) patch.channel_scope = channelScope;
  if (testUsernames !== undefined) patch.test_usernames = testUsernames;
  if (extraTriggers !== undefined) patch.extra_triggers = extraTriggers;
  if (canvasNotes !== undefined) patch.canvas_notes = canvasNotes;

  // A draft that starts testing runs like a live flow, so it takes a slot of the plan's active_flows:
  // counted under the account's publish lock in the transaction that saves it, so a concurrent
  // publish or test start cannot take the same slot.
  const startsTesting = !!testNumbers?.length || !!testUsernames?.length;
  let state;
  try {
    state = await withTenant(tenantOf(ctx), async (tx) => {
      if (startsTesting) {
        await lockAccountPublishing(tx, accountId);
        const [row] = await tx.$queryRaw<{ starts: boolean }[]>`SELECT status='draft' AND cardinality(test_numbers)=0
            AND cardinality(test_usernames)=0 AS starts
          FROM flows WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
        if (row?.starts) {
          const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM flows
            WHERE account_id=${accountId}::uuid AND id<>${id}::uuid
            AND (status='active' OR (status='draft' AND (cardinality(test_numbers)>0 OR cardinality(test_usernames)>0)))`;
          await gateWithinLimit(tx, accountId, 'active_flows', n + 1);
        }
      }
      if (channelScope !== undefined) await assertScopeChangeAllowed(tx, accountId, id, channelScope);
      await saveDraft(tx, { accountId, flowId: id, patch, nodes: body.nodes as VersionNode[] | undefined, baseUpdatedAt });
      return readPublishState(tx, accountId, id);
    });
  } catch (err) {
    // Stage 5 autosave: a newer draft is never overwritten silently (the editor offers Reload or Overwrite).
    if (err instanceof FlowVersionError && err.code === 'draft_changed' && err.detail.stale_draft) {
      return NextResponse.json({ error: t('flows.draftChanged'), code: 'draft_changed', updated_at: err.detail.updated_at }, { status: 409 });
    }
    return flowChannelErrorResponse(err) ?? flowVersionErrorResponse(err);
  }

  // Re-fetch and return the new state — the editor uses the response
  // to reconcile its local form state.
  const [{ data: flow }, { data: nodes }] = await Promise.all([
    admin.from('flows').select('*').eq('id', id).maybeSingle(),
    admin
      .from('flow_nodes')
      .select('*')
      .eq('flow_id', id)
      .order('created_at', { ascending: true }),
  ]);
  return NextResponse.json({ flow, nodes: nodes ?? [], ...state, ...builderSwitches() });
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  // Use the authenticated tenant client; role, the Origin/CSRF check and RLS all apply.
  try {
    await requireFlowMutation(_request);
  } catch (err) {
    return toErrorResponse(err);
  }

  const guard = await requireOwnership(id);
  if (!guard.ok) return NextResponse.json(guard.body, { status: guard.status });

  // A flow that was ever published has runs pinned to its versions and an
  // audit trail: it is archived (which ends or waits out its runs) before it
  // can be deleted. A never-published flow deletes as before.
  const { data: row, error: rowError } = await guard.db.from('flows').select('id,status,published_version_id').eq('id', id).maybeSingle();
  if (rowError) return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
  const flowRow = row as Pick<FlowRow, 'status' | 'published_version_id'> | null;
  if (flowRow?.published_version_id) {
    const { count, error: countError } = await guard.db.from('flow_runs').select('id', { count: 'exact', head: true })
      .eq('flow_id', id).eq('status', 'active');
    if (countError) return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
    if (flowRow.status !== 'archived' || (count ?? 0) > 0) {
      return NextResponse.json({ error: t('flows.useArchive'), active_runs: count ?? 0 }, { status: 409 });
    }
  }

  // CASCADE on flow_nodes / flow_runs / flow_run_events handles the
  // children. Active runs end abruptly — there's no graceful "drain"
  // mechanism in v1, but that's intentional: deleting a flow is a
  // deliberate destructive action and the partial unique index will
  // free up the contact for new triggers immediately.
  const { error } = await guard.db.from('flows').delete().eq('id', id);
  if (error) {
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
