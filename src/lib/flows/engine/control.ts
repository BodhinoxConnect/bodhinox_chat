// Flow engine, control group: moved out of engine.ts (batch 5) without changes; engine.ts re-exports the public names.
import { withoutDiscountCodes } from "../discount-code-vars";
import { botRepliesPaused } from "@/lib/whatsapp/bot-pause";
import { automatedConsentRefusal } from "@/lib/contacts/send-suppression";
import { openForHandOff } from "@/lib/inbox/quiet-chats";
import { enqueueJob } from "@/lib/jobs/queue";
import { isTestContact, isTestUsername, phoneDigits } from "../triggers";
import { conversionValue, isConversionEventName } from "../conversion-node";
import { queueConversionEvent } from "@/lib/meta-ads/capi";
import { isCurrencyCode } from "@/lib/commerce/money";
import { getWorkerPrisma } from "@/lib/db/prisma";
import { withTenant } from "@/lib/db/tenant";
import { flowAiTurnStarted, runFlowAiReply } from "@/lib/ai/flow-reply";
import { aiOnPhoneAppNumbersEnabled, phoneAppReplyPauseEndsAt } from "@/lib/ai/phone-app";
import { AI_REPLY_LIMITS, aiReplyHasGoals, aiReplyMaxTurns } from "../ai-reply-node";
import { instagramLimitProtectionEnabled } from "@/lib/instagram/config";
import { instagramAiReadable } from "@/lib/instagram/ai-readable";
import { holdForLimit, parkIfPaused, StepStoppedError, waitedFollowUp } from "./limit-hold";
import { productPicksEnabled } from "@/lib/commerce/product-picks-config";
import { SEND_FAILURE_NODE_TYPES } from "../send-failure-port";
import { customPlaceholderIds, fillPlaceholders, needsPick, usesContactPlaceholders, usesPickPlaceholders, type PlaceholderContact } from "../placeholders";
import { actionList, queuedFlowStarts, runActions, type ActionsResult } from "../nodes/actions";
import { planSmartDelay } from "../nodes/smart-delay";
import { contactTimeZone, usesContactTimeZone } from "../contact-time-zone";
import { runGoalTurn } from "@/lib/ai/goals";
import { instagramAutomationAllowed } from "@/lib/contacts/channel-consent";
import { storeOrderVars } from "@/lib/commerce/store-order-marketing";
import { handedOverForm } from "@/lib/customer-tickets/from-flow";
import { messengerRunRefusal } from "@/lib/messenger/automation";
import { workspaceTimezone } from "@/lib/analytics/range";
import { APPOINTMENT_STATE_VAR } from "../appointment-node";
import { databaseAdmin } from "../admin-client";
import { dispatchWebhookEvent } from "@/lib/webhooks/deliver";
import { runChannel } from "../channel-send";
import { scopeIncludes } from "@/lib/channels/capabilities";
import { workspaceValuesFor } from "@/lib/workspace/attributes";
import { type AiReplyNodeConfig, type DispatchInboundResult, type FlowNodeRow, type FlowRunRow, type ParsedInbound, type SmartDelayNodeConfig } from "../types";
import { timerKey, type TimerKind } from "../timer-key";
import { LIMIT_WAIT_VAR, limitWaitMark } from "../limit-wait";
import { closureForActiveRun, nodeTimeout } from "./helpers";
import { type AdminClient, loadFlow, loadRunGraph, logEvent, storedInstagramUsername } from "./run";
import { errorDetail, withoutAppointmentState } from "./commerce";
import { advanceFromNodeKey, claimReplyTransition, closeActiveRun, lostReplyRace, mergeWaitingRunVars } from "../engine";
import { startFlowById } from "./start";
import { handleFailedRun } from "./failure";

/**
 * Tiny `{{vars.foo}}` (and `{{workspace.key}}`) interpolation. Used by send_message + collect_input
 * prompt text so a captured `name` can show up in the next prompt
 * ("Thanks {{vars.name}}, what's your email?"). Missing vars render as
 * empty string — the same behavior as the automations engine.
 */
export function interpolateVars(template: string, vars: Record<string, unknown>, workspace: Record<string, string> = {}): string {
  if (!template) return "";
  // Workspace first: captured vars are customer input and must not expand placeholders
  // (one pass in fillPlaceholders). Stage 5 adds {{contact.*}}, {{custom.<id>}} and fallbacks;
  // the contact's values ride on the workspace record (textValues), so callers are unchanged.
  return fillPlaceholders(template, vars, workspace, (workspace as WithContact)[CONTACT_VALUES] ?? {});
}

export const CONTACT_VALUES = Symbol("contactPlaceholders");
export type WithContact = Record<string, string> & { [CONTACT_VALUES]?: PlaceholderContact };

/**
 * The values a step's text may use: workspace values (only queried when the
 * text has a workspace placeholder) and, when it uses {{contact.*}} or
 * {{custom.<id>}}, the run's contact. Read fresh for each step.
 */
export async function textValues(run: Pick<FlowRunRow, "account_id" | "contact_id" | "conversation_id">, text: string): Promise<Record<string, string>> {
  const ws = await workspaceValuesFor(run.account_id, text);
  if (!run.contact_id || !usesContactPlaceholders(text)) return ws;
  const found = foundPicks.get(run);
  const contact = await loadPlaceholderContact(run.account_id, run.contact_id, run.conversation_id, customPlaceholderIds(text),
    !found && productPicksEnabled() && usesPickPlaceholders(text));
  if (found && contact.fields) Object.assign(contact.fields, { productpick: found.name, productlink: found.url });
  return Object.assign({ ...ws }, { [CONTACT_VALUES]: contact }) as WithContact;
}

/** The product lacksPick just found for a run: the message shows that one, also when it sells out in between. */
const foundPicks = new WeakMap<object, { name: string; url: string }>();

/**
 * Backlog 357: true when a text needs the contact's recommended product (no fallback) and there is none, also while the switch is off:
 * the message must be left out. Not for a send (`intentKey`) that went out already or may have: its own intent answers it.
 */
export async function lacksPick(run: Pick<FlowRunRow, "account_id" | "contact_id">, text: string, intentKey: string): Promise<boolean> {
  foundPicks.delete(run);
  if (!needsPick(text)) return false;
  // Loaded here: it brings the shop code along, which most flows do not need.
  const { campaignPick } = await import("@/lib/commerce/product-picks");
  const { pick, sent } = await campaignPick(run.account_id, run.contact_id, [intentKey]);
  if (pick) foundPicks.set(run, pick);
  return !pick && !sent.size;
}

/** A filled-in text that goes along with something that is sent anyway (a payment, a backup SMS): empty when its recommended product is missing. */
export function textUnlessNoPick(text: string, vars: Record<string, unknown>, ws: Record<string, string>): string {
  return needsPick(text) && !(ws as WithContact)[CONTACT_VALUES]?.fields?.productpick ? "" : interpolateVars(text, vars, ws);
}

/** Why a step's message was left out (event and Failed path). */
export const NO_PICK_REASON = "no_recommended_product";
/** A payment step is not among them: a payment is never dropped for want of a recommendation, only its text (textUnlessNoPick). */
const PICK_STEPS: ReadonlySet<string> = new Set([...SEND_FAILURE_NODE_TYPES, "ig_private_reply"]);

/** lacksPick for a message step. Its backup SMS and the actions after an answer are not part of the message. */
export async function stepLacksPick(run: FlowRunRow, node: FlowNodeRow): Promise<boolean> {
  if (!PICK_STEPS.has(node.node_type)) return false;
  const text = JSON.stringify({ ...node.config, fallback_rule: undefined, on_success_actions: undefined });
  return lacksPick(run, text, `flow:${run.id}:${node.node_key}:${run.transition_seq ?? 0}:${run.reprompt_count}`);
}

/** The contact's own fields, Instagram username (this conversation's account), the named custom fields and, when asked for, their recommended product. */
export async function loadPlaceholderContact(accountId: string, contactId: string, conversationId: string | null, customIds: string[], withPick = false): Promise<PlaceholderContact> {
  return withTenant({ accountId, role: "owner" }, async (tx) => {
    const [row] = await tx.$queryRaw<{ name: string | null; email: string | null; phone: string | null; company: string | null; username: string | null }[]>`
      SELECT c.name, c.email, c.phone, c.company,
        (SELECT i.username FROM conversations v JOIN contact_channel_identities i ON i.account_id=v.account_id
            AND i.contact_id=v.contact_id AND i.instagram_account_id=v.instagram_account_id AND i.channel='instagram'
          WHERE v.account_id=c.account_id AND v.id=${conversationId}::uuid AND v.contact_id=c.id LIMIT 1) AS username
      FROM contacts c WHERE c.account_id=${accountId}::uuid AND c.id=${contactId}::uuid`;
    const ids = customIds.filter((id) => /^[0-9a-f-]{36}$/.test(id));
    const custom = ids.length ? await tx.$queryRaw<{ id: string; value: string | null }[]>`
      SELECT custom_field_id::text AS id, value FROM contact_custom_values
      WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND custom_field_id = ANY(${ids}::uuid[])` : [];
    // Loaded here: it brings the shop code along, which most flows do not need.
    const pick = withPick && row ? await (await import("@/lib/commerce/product-picks")).loadPickLinkTx(tx, accountId, contactId) : null;
    return {
      fields: row ? { name: row.name, email: row.email, phone: row.phone, company: row.company, username: row.username,
        productpick: pick?.name, productlink: pick?.url } : {},
      custom: Object.fromEntries(custom.map((c) => [c.id, c.value])),
    };
  }, getWorkerPrisma());
}

/**
 * `interpolateVars` for optional config fields (header_text, footer_text,
 * list section titles, row descriptions). An absent field stays absent
 * — `interpolateVars(undefined)` would return "" and meta-api treats
 * header/footer/description by truthiness, so "" is harmless there, but
 * keeping `undefined` means the payload we log and send matches what
 * the author configured rather than sprouting empty strings.
 */
export function interpolateOptionalVars(
  template: string | undefined,
  vars: Record<string, unknown>,
  workspace: Record<string, string> = {},
): string | undefined {
  return template === undefined || template === null
    ? undefined
    : interpolateVars(template, vars, workspace);
}

/**
 * One AI turn of an ai_reply step (lib/ai/flow-reply.ts) and its event:
 * `ai_replied` with the score and citations (document ids, titles and
 * urls, never content) or `ai_handoff` with a reason code. Returns the
 * port to follow, or null to keep waiting for the next follow-up, plus
 * the run vars to store (the answer under var_key).
 */
export async function aiReplyTurn(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  intentKey: string,
  answerNumber: number,
  /** Only when the run enters the step: runFlowAiReply's no_message_yet. */
  enteringRunId?: string,
): Promise<{ next: string | null; vars?: Record<string, unknown>; ended?: true }> {
  const cfg = node.config as unknown as Partial<AiReplyNodeConfig>;
  const outcome = await runFlowAiReply({
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    config: cfg,
    intentKey,
    runId: enteringRunId,
  });
  if (outcome.kind === "answered") {
    await logEvent(db, run.id, "ai_replied", node.node_key, {
      whatsapp_message_id: outcome.whatsappMessageId,
      score: outcome.score,
      turn: answerNumber,
      citations: outcome.citations,
    });
    const vars = cfg.var_key ? { ...run.vars, [cfg.var_key]: outcome.text.slice(0, AI_REPLY_LIMITS.varValue) } : undefined;
    return { next: answerNumber < aiReplyMaxTurns(node.config) ? null : cfg.next_node_key ?? "", vars };
  }
  if (outcome.kind === "unavailable" && (outcome.reason === "send_uncertain" || outcome.reason === "turn_uncertain")) {
    // The answer may have reached the customer (or the turn may already be
    // billed): never follow the handoff port or send more bot messages on
    // top of it. End the run, like send_message does, for reconciliation.
    const reason = `ai_reply_${outcome.reason}`;
    await logEvent(db, run.id, "error", node.node_key, { reason, turn: answerNumber });
    await endRun(db, run.id, "failed", reason);
    return { next: null, ended: true };
  }
  if (outcome.kind === "unavailable" && outcome.reason === "phone_app_reply") {
    // v1.1-c: the owner answered this chat from the phone app. The step keeps
    // waiting (the caller schedules the reply timeout) instead of leaving by its
    // hand-over port; the next customer message after the pause ends is answered.
    // A reply timeout that falls inside the pause is moved past it (handleFlowTimer).
    await logEvent(db, run.id, "ai_handoff", node.node_key, { reason: "phone_app_reply", turn: answerNumber, waiting: true });
    return { next: null };
  }
  if (outcome.kind === "unavailable" && outcome.reason === "no_message_yet") {
    // A06: a ref link started the run; the first message the customer writes is answered.
    await logEvent(db, run.id, "ai_handoff", node.node_key, { reason: "no_message_yet", turn: answerNumber, waiting: true });
    return { next: null };
  }
  // Backlog 262: certainly not sent, and the account is limited now: the step waits and answers later.
  if (outcome.kind === "unavailable" && outcome.reason === "send_failed")
    await parkIfPaused(db, run, node, enteringRunId ? undefined : { turns: answerNumber - 2, intentKey });
  await logEvent(db, run.id, "ai_handoff", node.node_key, outcome.kind === "handoff"
    ? { reason: outcome.reason, score: outcome.score, turn: answerNumber, citations: outcome.citations }
    : { reason: outcome.reason, turn: answerNumber });
  return { next: cfg.handoff_next ?? "" };
}

/**
 * The person's message on an ai_reply step that is waiting: the step's next turn. While Instagram limits the account the run waits at the
 * step instead, before the model is asked (backlog 262), and answerAfterLimit takes the turn.
 */
export async function aiFollowUp(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, nodes: Map<string, FlowNodeRow>,
  message: Extract<ParsedInbound, { kind: "text" }>, /** Taken up again after a limit: the turn was not counted yet. */ resumed = false): Promise<DispatchInboundResult> {
  const goals = aiReplyHasGoals(node.config);
  const intentKey = goals ? goalIntentKey(run, node, message) : `flow-ai:${run.id}:${message.meta_message_id}`;
  const waiting: DispatchInboundResult = { consumed: true, flow_run_id: run.id, outcome: "waiting" };
  try {
    if (instagramLimitProtectionEnabled() && !(await flowAiTurnStarted(run.account_id, intentKey))
      && await holdForLimit(db, run, node, { turns: run.reprompt_count, intentKey })) return waiting;
    return await (goals ? continueGoalStep(db, run, node, nodes, message) : continueAiReplyNode(db, run, node, nodes, message.meta_message_id, resumed));
  } catch (err) {
    if (err instanceof StepStoppedError) return waiting;
    throw err;
  }
}

/** The next turn of a goal-driven AI step (Stage 5). */
async function continueGoalStep(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, nodes: Map<string, FlowNodeRow>, message: ParsedInbound): Promise<DispatchInboundResult> {
  // The turn is claimed first (transition_seq moves on), so two messages cannot both answer it.
  const seq = (run.transition_seq ?? 0) + 1;
  let claim = db.from("flow_runs").update({ transition_seq: seq, last_advanced_at: new Date().toISOString() })
    .eq("id", run.id).eq("status", "active").eq("current_node_key", node.node_key).eq("transition_seq", run.transition_seq ?? 0);
  if (run.flow_version_id) claim = claim.eq("flow_version_id", run.flow_version_id);
  const claimed = await claim.select("id");
  if (claimed.error || !Array.isArray(claimed.data) || claimed.data.length !== 1) return lostReplyRace(db, run, node.node_key);
  run.transition_seq = seq;
  const turn = await goalTurn(db, run, node, message);
  if (turn.next === null) {
    if (turn.vars) await mergeWaitingRunVars(db, run, turn.vars);
    await scheduleReplyTimeout(db, run, node);
    return { consumed: true, flow_run_id: run.id, outcome: "waiting" };
  }
  const vars = turn.vars && Object.keys(turn.vars).length ? { ...run.vars, ...turn.vars } : null;
  if (!(await claimReplyTransition(db, run, turn.next, vars ? { vars } : {}))) return lostReplyRace(db, run, node.node_key);
  if (vars) run.vars = vars;
  const outcome = await advanceFromNodeKey(db, run, turn.next, nodes);
  return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
}

const goalIntentKey = (run: FlowRunRow, node: FlowNodeRow, message: Extract<ParsedInbound, { meta_message_id: string }>) => `flow-ai-goal:${run.id}:${node.node_key}:${message.meta_message_id}`;

/** A follow-up waited for a limit: the AI step now answers what the person wrote since the bot's last message, or waits on when that is nothing. */
async function answerAfterLimit(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, nodes: Map<string, FlowNodeRow>, turns: number): Promise<void> {
  const rows = (await withTenant({ accountId: run.account_id, role: "owner" }, (tx) => tx.$queryRaw<{ type: string; text: string | null; mid: string }[]>`
    SELECT m.content_type AS type, m.content_text AS text, m.message_id AS mid FROM messages m
    WHERE m.account_id=${run.account_id}::uuid AND m.conversation_id=${run.conversation_id}::uuid AND m.sender_type='customer'
      AND m.message_id IS NOT NULL
      AND m.created_at > COALESCE((SELECT max(b.created_at) FROM messages b WHERE b.account_id=m.account_id
        AND b.conversation_id=m.conversation_id AND b.sender_type<>'customer'), '-infinity')
    ORDER BY m.created_at, m.id`, getWorkerPrisma())).filter((r) => instagramAiReadable(r.type, r.text));
  // The wait set the count to 0. A worker that stopped after this turn was answered finds nothing to answer, and the count is right already.
  if (rows.length || run.reprompt_count === 0) {
    const { error } = await db.from("flow_runs").update({ reprompt_count: turns })
      .eq("id", run.id).eq("status", "active").eq("transition_seq", run.transition_seq ?? 0);
    if (error) throw new Error("Flow follow-up update failed");
    run.reprompt_count = turns;
  }
  if (rows.length) await aiFollowUp(db, run, node, nodes, { kind: "text", text: rows.map((r) => r.text).join("\n"), meta_message_id: rows[rows.length - 1].mid }, true);
  else await scheduleReplyTimeout(db, run, node);
}

/**
 * A follow-up message on an ai_reply step that is waiting. The turn is
 * claimed first (transition_seq moves on, so the old reply timeout goes
 * stale and two inbounds cannot both answer), then answered under an
 * outbound intent keyed by the inbound message. The step moves on after
 * its last allowed answer, or through its handoff port.
 */
async function continueAiReplyNode(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  nodes: Map<string, FlowNodeRow>,
  inboundMessageId: string,
  resumed: boolean,
): Promise<DispatchInboundResult> {
  const intentKey = `flow-ai:${run.id}:${inboundMessageId}`;
  // A retry of this inbound (the worker stopped after the turn began)
  // already claimed and counted it: replay that turn instead of claiming
  // another, so the turn counter does not skip and the AI is not re-run.
  let turns = run.reprompt_count;
  if (resumed || !(await flowAiTurnStarted(run.account_id, intentKey))) {
    const seq = (run.transition_seq ?? 0) + 1;
    turns = run.reprompt_count + 1;
    const { data, error } = await db
      .from("flow_runs")
      .update({ transition_seq: seq, reprompt_count: turns, last_advanced_at: new Date().toISOString() })
      .eq("id", run.id)
      .eq("status", "active")
      .eq("current_node_key", node.node_key)
      .eq("transition_seq", run.transition_seq ?? 0)
      .eq("reprompt_count", run.reprompt_count)
      .select("id");
    if (error || !Array.isArray(data) || data.length !== 1) return lostReplyRace(db, run, node.node_key);
    Object.assign(run, { transition_seq: seq, reprompt_count: turns });
  }
  // Answers sent so far on this step: the first one plus one per follow-up.
  const turn = await aiReplyTurn(db, run, node, intentKey, turns + 1);
  if (turn.ended) return { consumed: true, flow_run_id: run.id, outcome: "completed" };
  if (turn.next === null) {
    if (turn.vars) await mergeWaitingRunVars(db, run, turn.vars as Record<string, string>);
    await scheduleReplyTimeout(db, run, node);
    return { consumed: true, flow_run_id: run.id, outcome: "waiting" };
  }
  if (!(await claimReplyTransition(db, run, turn.next, turn.vars ? { vars: turn.vars } : {}))) {
    return lostReplyRace(db, run, node.node_key);
  }
  if (turn.vars) run.vars = turn.vars;
  const outcome = await advanceFromNodeKey(db, run, turn.next, nodes);
  return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
}

/**
 * Ends a run that is still active. A run an agent paused or the sweep timed
 * out meanwhile keeps that ending (and emits no flow.completed). Returns
 * whether this call ended the run. A run this call ends 'failed' is handed to
 * the team with one holding message and alerts admins (handleFailedRun, once
 * per run: only the caller that moved it off 'active' gets here; never throws).
 */
export async function endRun(
  db: AdminClient,
  runId: string,
  status: "completed" | "handed_off" | "timed_out" | "failed" | "cancelled",
  reason: string,
): Promise<boolean> {
  const { data, error } = await db
    .from("flow_runs")
    .update({
      status,
      ended_at: new Date().toISOString(),
      end_reason: reason,
      wait_until: null,
    })
    .eq("id", runId)
    .eq("status", "active")
    .select("id,account_id,flow_id,contact_id,conversation_id,vars,user_id,run_kind");
  if (error) throw new Error("Flow run end failed");
  const row = (data as Record<string, unknown>[] | null)?.[0];
  if (!row) return false;
  // Queued start_flow starts follow only a run that finished normally: never one
  // cancelled (opted out, window closed, stopped), failed, handed off, timed out
  // or ended because its own Actions step paused automations.
  if (status === "completed" && reason !== "automations_paused") await startQueuedFlows(row);
  if (status === "failed") await handleFailedRun(db, row, reason);
  if (status !== "completed") return true;
  // Best-effort: the run already ended and its messages went out, so a
  // failed enqueue must not mark the inbound stage uncertain.
  await dispatchWebhookEvent(db, row.account_id as string, "flow.completed", {
    flow_run_id: row.id,
    flow_id: row.flow_id,
    contact_id: row.contact_id,
    conversation_id: row.conversation_id,
    // A discount code works for whoever enters it, so it goes to the customer only (backlog 341).
    vars: withoutDiscountCodes(row.vars),
    end_reason: reason,
  }).catch(() => console.error("[flows] flow.completed webhook enqueue failed", { runId }));
  return true;
}

/** How many start_flow hops led to a run (run variable), and the most a chain may take. */
export const START_DEPTH_VAR = "_start_depth";
export const START_FLOW_MAX_CHAIN = 5;
export function startChainDepth(vars: Readonly<Record<string, unknown>>): number {
  const raw = vars[START_DEPTH_VAR];
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 0;
}

/**
 * The flows an Actions step queued with start_flow (Stage 5). A conversation
 * has one active run, so they start once this run has ended, in order, each
 * through startFlowById (live flow of this workspace, on this channel, bot not
 * paused). Ids only are logged; a failure never undoes the run's ending.
 */
export async function startQueuedFlows(row: Record<string, unknown>): Promise<void> {
  const vars = row.vars && typeof row.vars === "object" ? row.vars as Record<string, unknown> : {};
  const flowIds = queuedFlowStarts(vars).filter((id) => id !== row.flow_id);
  if (!flowIds.length || typeof row.contact_id !== "string" || typeof row.conversation_id !== "string") return;
  // Flows that start each other in a ring stop after START_FLOW_MAX_CHAIN hops (the validator flags such rings too).
  const depth = startChainDepth(vars) + 1;
  if (depth > START_FLOW_MAX_CHAIN) {
    console.warn("[flows] start_flow chain limit reached", { runId: row.id });
    return;
  }
  // Unsubscribed on Instagram (5D consent): no further automated flow starts there.
  const accountId = row.account_id as string;
  const { data: conv } = await databaseAdmin().from("conversations").select("channel")
    .eq("account_id", accountId).eq("id", row.conversation_id).maybeSingle();
  if ((conv as { channel?: string | null } | null)?.channel === "instagram"
    && !(await instagramAutomationAllowed(accountId, row.contact_id))) {
    console.warn("[flows] queued flow not started", { runId: row.id, outcome: "contact_opted_out" });
    return;
  }
  let form: Awaited<ReturnType<typeof handedOverForm>> | undefined;
  for (const flowId of flowIds) {
    try {
      // Backlog 179: a failed read starts nothing, like any other failure here, so no ticket opens beside the form's own.
      form ??= await handedOverForm({ id: row.id as string, account_id: accountId, contact_id: row.contact_id, vars });
      const started = await startFlowById({
        accountId, userId: row.user_id as string, contactId: row.contact_id,
        conversationId: row.conversation_id, flowId, vars: { ...storeOrderVars(vars), ...form, [START_DEPTH_VAR]: depth }, entryLimit: false,
        message: { kind: "text", text: "", meta_message_id: `start-flow:${row.id as string}:${flowId}` },
      });
      if (started.outcome === "started") break;
      console.warn("[flows] queued flow not started", { runId: row.id, flowId, outcome: started.outcome });
    } catch {
      console.error("[flows] queued flow start failed", { runId: row.id, flowId });
    }
  }
}

// ============================================================
// Timers. A delay or a wait-for-reply timeout is a `flow.timer` job
// keyed by the run's transition_seq: any reply, timer or delay moves
// the seq on, so a timer that lost its race finds a different seq and
// does nothing.
// ============================================================

/**
 * Parks the run on `node` until its delay ends. The job is queued
 * before the run moves, so a crash in between leaves at worst a timer
 * that finds a stale seq.
 */
export async function scheduleDelay(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  seconds: number,
  /** Waiting for a comment DM slot or for quiet hours to end (LIMIT_WAIT_VAR), not an ordinary delay. */
  limitWait = false,
  extraVars?: Record<string, unknown>,
): Promise<"scheduled" | "lost" | "failed"> {
  const seq = (run.transition_seq ?? 0) + 1;
  const vars = limitWait || extraVars ? { vars: { ...run.vars, ...extraVars, ...(limitWait ? { [LIMIT_WAIT_VAR]: limitWaitMark(run.id, seq) } : {}) } } : {};
  const until = new Date(Date.now() + seconds * 1000);
  try {
    await enqueueJob("flow.timer", { runId: run.id, nodeKey: node.node_key, seq, kind: "delay" }, {
      tenantId: run.account_id,
      runAt: until,
      dedupeKey: timerKey(run.id, seq, "delay", node.node_key),
    });
  } catch (err) {
    await logEvent(db, run.id, "error", node.node_key, {
      reason: "delay_schedule_failed",
      detail: errorDetail(err),
    });
    await endRun(db, run.id, "failed", "delay_schedule_failed");
    return "failed";
  }
  let q = db
    .from("flow_runs")
    .update({
      current_node_key: node.node_key,
      transition_seq: seq,
      reprompt_count: 0,
      delay_until: until.toISOString(),
      wait_until: null,
      last_advanced_at: new Date().toISOString(),
      ...vars,
    })
    .eq("id", run.id)
    .eq("status", "active")
    .eq("transition_seq", run.transition_seq ?? 0);
  q = run.current_node_key === null ? q.is("current_node_key", null) : q.eq("current_node_key", run.current_node_key);
  if (run.flow_version_id) q = q.eq("flow_version_id", run.flow_version_id);
  const { data, error } = await q.select("id");
  if (error) {
    // The queued timer cannot match a run that never moved, so end the run rather than strand it.
    await logEvent(db, run.id, "error", node.node_key, { reason: "delay_schedule_failed" });
    await endRun(db, run.id, "failed", "delay_schedule_failed");
    return "failed";
  }
  if (!Array.isArray(data) || data.length !== 1) {
    await logEvent(db, run.id, "error", node.node_key, { reason: "lost_race_during_delay" });
    return "lost";
  }
  Object.assign(run, { current_node_key: node.node_key, transition_seq: seq, reprompt_count: 0, delay_until: until.toISOString(), ...vars });
  // A06: the end of a pause in the contact's own time zone would tell every member that zone, so only the setting is logged.
  await logEvent(db, run.id, "delay_scheduled", node.node_key,
    usesContactTimeZone(node.config) ? { contact_timezone: true } : { seconds, until: until.toISOString() });
  return "scheduled";
}

/** After a node starts waiting for a reply, queues its timeout (if any). Best-effort: the stale sweep is the backstop. */
export async function scheduleReplyTimeout(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<void> {
  const timeout = nodeTimeout(node.config, node.node_type);
  if (!timeout) return;
  const seq = run.transition_seq ?? 0;
  try {
    await enqueueJob("flow.timer", { runId: run.id, nodeKey: node.node_key, seq, kind: "timeout" }, {
      tenantId: run.account_id,
      runAt: new Date(Date.now() + timeout.minutes * 60_000),
      // A re-prompt reuses the key, so the timeout still counts from the first prompt.
      dedupeKey: timerKey(run.id, seq, "timeout", node.node_key),
    });
  } catch (err) {
    await logEvent(db, run.id, "error", node.node_key, {
      reason: "timeout_schedule_failed",
      detail: errorDetail(err),
    });
  }
}

/**
 * Whether the person of the run's Instagram chat sent STOP there. Asked of the contact the chat is on now: a link can
 * have moved it since the run started. False on any other channel.
 */
export async function stoppedOnInstagram(db: AdminClient, run: FlowRunRow): Promise<boolean> {
  if ((await runChannel(run)) !== "instagram") return false;
  const { data, error } = await db.from("conversations").select("contact_id")
    .eq("account_id", run.account_id).eq("id", run.conversation_id!).maybeSingle();
  if (error) throw new Error("Flow conversation contact lookup failed");
  const contactId = (data as { contact_id?: string | null } | null)?.contact_id;
  return !contactId || !(await instagramAutomationAllowed(run.account_id, contactId));
}

/**
 * Runs a due `flow.timer` job. Every check repeats here because the
 * run may have moved, ended or been taken over while the job waited.
 */
export async function handleFlowTimer(payload: {
  accountId: string;
  runId: string;
  nodeKey: string;
  seq: number;
  kind: TimerKind;
}): Promise<"fired" | "stale"> {
  const db = databaseAdmin();
  const { data, error } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", payload.accountId)
    .eq("id", payload.runId)
    .maybeSingle();
  if (error) throw new Error("Flow timer run lookup failed");
  const run = data as FlowRunRow | null;
  if (!run || run.status !== "active") return "stale";
  const seq = run.transition_seq ?? 0;
  const due = seq === payload.seq && run.current_node_key === payload.nodeKey && (payload.kind === "delay") === Boolean(run.delay_until);
  // A worker that died after claiming this timer but before the next step
  // finished left the run claimed and untouched since: carry on from there.
  // Re-running is safe because the sends' dispatchOnce keys repeat.
  // A follow-up that waited for a limit claims its turn too, so it is one further on (backlog 262).
  const followUp = payload.kind === "delay" ? waitedFollowUp(run, payload.seq) : null;
  const claimedEarlier = !run.delay_until && (seq === payload.seq + 1 ? run.reprompt_count === 0 || followUp !== null : followUp !== null && seq === payload.seq + 2);
  if (!due && !claimedEarlier) return "stale";
  const { flow, nodes } = await loadRunGraph(db, run);
  const timer = nodes.get(payload.nodeKey);
  const timeout = timer ? nodeTimeout(timer.config, timer.node_type) : null;
  const resumeAt = payload.kind === "delay" ? payload.nodeKey : timeout?.next;
  if (!due && (!resumeAt || run.current_node_key !== resumeAt)) return "stale";
  const now = new Date();
  const { data: contact } = await db
    .from("contacts")
    .select("blocked_at,phone")
    .eq("account_id", run.account_id)
    .eq("id", run.contact_id!)
    .maybeSingle();
  const testContact = Boolean(flow) && (isTestContact(flow!, phoneDigits((contact as { phone?: string | null } | null)?.phone))
    || ((flow!.test_usernames ?? []).length > 0 && Boolean(run.conversation_id)
      && isTestUsername(flow!, await storedInstagramUsername(run.account_id, run.contact_id!, run.conversation_id!))));
  const closure = closureForActiveRun({ run, flow, nodeKeys: nodes, now, testContact });
  if (closure) {
    await closeActiveRun(db, run, closure, now);
    return "fired";
  }
  // v1.1-c (switch on): an ai_reply step whose reply timeout fell inside a
  // phone-app pause keeps waiting. Its timeout is queued again to run its full
  // length from the pause end, so the next customer message after the pause
  // is still answered. Any other pause, a block or a hand-over cancels below.
  if (due && payload.kind === "timeout" && timer?.node_type === "ai_reply" && timeout && run.conversation_id && contact
      && !(contact as { blocked_at?: string | null }).blocked_at && aiOnPhoneAppNumbersEnabled()) {
    const pauseEnd = await phoneAppReplyPauseEndsAt(run.account_id, run.conversation_id);
    if (pauseEnd) {
      await enqueueJob("flow.timer", { runId: run.id, nodeKey: payload.nodeKey, seq: payload.seq, kind: "timeout" }, {
        tenantId: run.account_id,
        runAt: new Date(pauseEnd.getTime() + timeout.minutes * 60_000),
        dedupeKey: `${timerKey(run.id, payload.seq, "timeout", payload.nodeKey)}:phone-app:${pauseEnd.getTime()}`,
      });
      await logEvent(db, run.id, "delay_scheduled", payload.nodeKey, { reason: "phone_app_reply", pause_until: pauseEnd.toISOString() });
      return "stale";
    }
  }
  // An agent took over or the contact was blocked while the run waited: no more bot messages.
  if (!run.conversation_id || !contact || (contact as { blocked_at?: string | null }).blocked_at ||
      (await botRepliesPaused(run.account_id, run.conversation_id))) {
    await endRun(db, run.id, "cancelled", "bot_paused_during_wait");
    return "fired";
  }
  // v1.1-i: opted out of every automated message while the run waited.
  if (await automatedConsentRefusal(run.account_id, { conversationId: run.conversation_id }, "automated")) {
    await endRun(db, run.id, "cancelled", "contact_opted_out");
    return "fired";
  }
  // Stage 5: unsubscribed on Instagram while the run waited (a smart delay, a reply delay): nothing more is sent.
  if (scopeIncludes(flow?.channel_scope, "instagram") && (await stoppedOnInstagram(db, run))) {
    await endRun(db, run.id, "cancelled", "contact_opted_out");
    return "fired";
  }
  // v2.3-g: Messenger was switched off, left the plan, or the person sent STOP there while the run waited.
  const refusal = scopeIncludes(flow?.channel_scope, "messenger") ? await messengerRunRefusal(run) : null;
  if (refusal) {
    await endRun(db, run.id, "cancelled", refusal);
    return "fired";
  }
  if (payload.kind === "delay") {
    if (due) {
      let claim = db
        .from("flow_runs")
        .update({ delay_until: null, transition_seq: payload.seq + 1, last_advanced_at: now.toISOString() })
        .eq("id", run.id)
        .eq("status", "active")
        .eq("current_node_key", payload.nodeKey)
        .eq("transition_seq", payload.seq);
      if (run.flow_version_id) claim = claim.eq("flow_version_id", run.flow_version_id);
      const { data: claimed, error: claimError } = await claim.select("id");
      if (claimError) throw new Error("Flow delay claim failed");
      if (!Array.isArray(claimed) || claimed.length !== 1) return "stale";
      Object.assign(run, { delay_until: null, transition_seq: payload.seq + 1 });
    }
    if (followUp !== null && timer?.node_type === "ai_reply") await answerAfterLimit(db, run, timer, nodes, followUp);
    else await advanceFromNodeKey(db, run, payload.nodeKey, nodes, payload.nodeKey);
    return "fired";
  }
  if (!timeout) return "stale";
  if (due) {
    // A book_appointment step that timed out drops its progress in the same claim.
    const vars = timer?.node_type === "book_appointment" && APPOINTMENT_STATE_VAR in run.vars ? withoutAppointmentState(run.vars) : null;
    if (!(await claimReplyTransition(db, run, timeout.next, vars ? { vars } : {}))) return "stale";
    if (vars) run.vars = vars;
    await logEvent(db, run.id, "timeout", payload.nodeKey, timeout.expired
      ? { reason: "answer_expired", hours: timeout.minutes / 60 }
      : { reason: "node_timeout", minutes: timeout.minutes });
  }
  await advanceFromNodeKey(db, run, timeout.next, nodes);
  return "fired";
}

/**
 * A conversion_event step: queues the event in its own worker transaction
 * (this executor holds no transaction). The id is `flow:<run>:<node>:<event>`,
 * so a loop revisit or a re-run after a crash is a no-op. A value is sent only
 * with a currency. Purchase is never reported from a flow: its run-keyed id
 * would not dedupe with the order-keyed one from payment links and orders. Never throws: a failure must not strand the customer, and
 * only the error's name is kept (no customer content).
 */
export async function runConversionEvent(run: FlowRunRow, node: FlowNodeRow): Promise<{ queued: boolean; error?: string }> {
  const cfg = node.config;
  // Purchase is rejected here too (payments and orders report it, keyed by the order).
  if (!isConversionEventName(cfg.event_name)) return { queued: false, error: "invalid_event" };
  if (!run.contact_id) return { queued: false };
  const value = conversionValue(run.vars, cfg.value_var);
  const currency = isCurrencyCode(cfg.currency) ? cfg.currency : undefined;
  try {
    // Stage 4C: on an Instagram conversation the event is an Instagram one (attributed by its ad message).
    const instagram = (await runChannel(run)) === "instagram";
    const queued = await queueConversionEvent(run.account_id, {
      eventName: cfg.event_name,
      source: "flow",
      sourceId: `${run.id}:${node.node_key}`,
      contactId: run.contact_id,
      ...(instagram ? { channel: "instagram" as const, conversationId: run.conversation_id } : {}),
      ...(value !== undefined && currency ? { value, currency } : {}),
    });
    return { queued };
  } catch (err) {
    return { queued: false, error: err instanceof Error ? err.name : "error" };
  }
}

// ============================================================
// The synchronous advance loop. Walks through auto-advance nodes
// until it hits one that suspends (send_buttons/send_list) or
// terminates (handoff/end). Each suspending node persists the
// new current_node_key before returning.
// ============================================================

/**
 * Runs an Actions list of a step (Stage 5, nodes/actions.ts) from its cursor:
 * the Actions step itself (suffix '') or a question's actions on a valid
 * answer (':ok'). Skipped actions are logged with a reason code, the ones that
 * ran with their types only (never a value).
 */
export async function runActionsNode(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, raw: unknown, suffix: "" | ":ok",
  nodes?: ReadonlyMap<string, FlowNodeRow>): Promise<ActionsResult> {
  const actions = actionList(raw);
  const channel = await runChannel(run);
  if (channel === "webchat") {
    // left-e: actions can write contact data, consent and WhatsApp sends: none runs for an anonymous visitor.
    const skipped = actions.map((a, index) => ({ index, type: a.type, reason: "unavailable_on_channel" as const }));
    for (const s of skipped) await logEvent(db, run.id, "error", node.node_key, { reason: `action_${s.reason}`, action: s.type, index: s.index });
    return { ran: [], skipped, paused: false };
  }
  const flowName = actions.some((a) => a.type === "notify_team") ? (await loadFlow(db, run.flow_id))?.name ?? "" : "";
  const result = await runActions({
    db, run, nodeKey: node.node_key, channel, flowName, cursorSuffix: suffix, nodes,
    interpolate: async (text) => interpolateVars(text, run.vars, await textValues(run, text)),
  }, actions);
  for (const s of result.skipped) {
    await logEvent(db, run.id, "error", node.node_key, { reason: `action_${s.reason}`, action: s.type, index: s.index });
  }
  if (result.ran.length) await logEvent(db, run.id, "attribute_set", node.node_key, { actions: result.ran, ...(suffix ? { on: "answer" } : {}) });
  return result;
}

/** A smart delay's plan for this run: the contact's own (A06), the step's or the workspace's time zone and, when it reads one, the custom field's value. */
export async function planSmartDelayFor(db: AdminClient, run: FlowRunRow, cfg: SmartDelayNodeConfig): Promise<ReturnType<typeof planSmartDelay>> {
  const fieldId = cfg.mode === "duration" ? cfg.amount_field_id : cfg.date_field_id;
  const now = new Date();
  const [contactZone, timezone, fieldValue] = await withTenant({ accountId: run.account_id, role: "owner" }, async (tx) => {
    const own = usesContactTimeZone(cfg) ? await contactTimeZone(tx, run.account_id, run.contact_id, now) : null;
    const zone = await workspaceTimezone(tx, run.account_id);
    if (!fieldId || !run.contact_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fieldId)) return [own, zone, null] as const;
    const [row] = await tx.$queryRaw<{ value: string | null }[]>`SELECT value FROM contact_custom_values
      WHERE account_id=${run.account_id}::uuid AND contact_id=${run.contact_id}::uuid AND custom_field_id=${fieldId}::uuid`;
    return [own, zone, row?.value ?? null] as const;
  }, getWorkerPrisma());
  return planSmartDelay(contactZone ? { ...cfg, timezone: contactZone } : cfg, { now, timezone, fieldValue });
}

/**
 * One turn of an ai_reply step with goals (Stage 5, lib/ai/goals.ts). Returns
 * the port to follow, or null to wait for the person's next message. The AI
 * sends through its own gate, budget, safety checks and outbound intent.
 */
export async function goalTurn(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, message: ParsedInbound | null): Promise<{ next: string | null; vars?: Record<string, string> }> {
  const cfg = node.config as unknown as Partial<AiReplyNodeConfig>;
  let result: Awaited<ReturnType<typeof runGoalTurn>>;
  try {
    result = await runGoalTurn(run, node, message);
  } catch (err) {
    await logEvent(db, run.id, "error", node.node_key, { reason: "ai_goal_failed", detail: errorDetail(err) });
    return { next: cfg.handoff_next ?? "" };
  }
  switch (result.outcome) {
    case "waiting":
      await logEvent(db, run.id, "ai_handoff", node.node_key, { goals: true, reason: "no_message_yet", waiting: true });
      return { next: null };
    case "continue":
      await logEvent(db, run.id, "ai_replied", node.node_key, { goals: true });
      return { next: null, vars: result.vars };
    case "finished":
      await logEvent(db, run.id, "ai_replied", node.node_key, { goals: true, finished: true });
      return { next: cfg.finish_next ?? "", vars: result.vars };
    case "unavailable":
      // Backlog 262: nothing went out and the account is limited now: the step waits and takes this turn later.
      await parkIfPaused(db, run, node, message ? { turns: 0, intentKey: goalIntentKey(run, node, message) } : undefined);
    // falls through
    case "handoff":
      await logEvent(db, run.id, "ai_handoff", node.node_key, { goals: true, reason: result.outcome });
      return { next: cfg.handoff_next ?? "" };
  }
}

/** The failure-style port a step offers, taken when the step cannot run on the conversation's channel. */
export function channelFailurePort(config: Record<string, unknown>): string | null {
  for (const key of ["failed_next", "unavailable_next", "handoff_next"]) {
    const next = config[key];
    if (typeof next === "string" && next) return next;
  }
  return null;
}

/** A step this channel cannot run and no failure port: the conversation goes to a person. */
export async function handOffUnavailable(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<{ outcome: "handed_off" }> {
  if (run.conversation_id) {
    const alertTeam = await openForHandOff(run.account_id, run.conversation_id);
    await db
      .from("conversations")
      .update({ status: "pending", bot_paused: true, updated_at: new Date().toISOString() })
      .eq("account_id", run.account_id)
      .eq("id", run.conversation_id);
    await alertTeam();
  }
  await logEvent(db, run.id, "handoff", node.node_key, { reason: "unavailable_on_channel" });
  await endRun(db, run.id, "handed_off", "unavailable_on_channel");
  return { outcome: "handed_off" };
}
