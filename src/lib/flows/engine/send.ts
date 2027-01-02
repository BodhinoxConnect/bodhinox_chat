// Flow engine, send group: moved out of engine.ts (batch 5) without changes; engine.ts re-exports the public names.
import { NoNumberError } from "@/lib/whatsapp/numbers";
import { igCommentSellingEnabled, igPublicReplyV2Enabled, instagramBackupPublicReplyEnabled, instagramLimitProtectionEnabled, instagramOwnerLimitsEnabled } from "@/lib/instagram/config";
import { backupReplies } from "@/lib/instagram/comment-matching";
import { encodePostback } from "@/lib/instagram/postback-payloads";
import { PRIVATE_REPLY_RETRY_MS, postCommentPublicReply, sendCommentPrivateReply, staffReplied } from "@/lib/instagram/private-reply";
import { validCommentReply, type IgGenericCard, type IgTemplateButton, type QuickReply } from "@/lib/instagram/graph-limits";
import { instagramAutomatedWindowOpen } from "@/lib/channels/sender";
import { sendTemplateOnce, templateConsentRefusal } from "@/lib/actions/send";
import { backUpSend, type WhatsAppOutcome } from "@/lib/fallback/after-send";
import { countsAsMarketing } from "@/lib/fallback/rule";
import { sendGuardEnabled } from "@/lib/send-guard/flag";
import { checkSendGuard, releaseUntried, type SendGuardVerdict } from "@/lib/send-guard/guard";
import { resolveTemplateRow } from "@/lib/whatsapp/template-body";
import { linkFormSends, templateFlowTokens } from "@/lib/whatsapp/forms/send";
import { formReportsEnabled } from "@/lib/whatsapp/forms/reports-flag";
import { getWorkerPrisma } from "@/lib/db/prisma";
import { withTenant } from "@/lib/db/tenant";
import { trackedUrl } from "../link-tracking";
import { buyButtonUrl } from "../buy-button";
import { effectiveTriggers } from "../flow-triggers";
import { flowSend, runChannel } from "../channel-send";
import { flowTemplateSendExtras } from "@/lib/whatsapp/template-send-params";
import { type SendTemplateNodeConfig, type FlowNodeRow, type FlowRunRow, type SendButtonsNodeConfig, type SendListNodeConfig, type IgCard, type IgPrivateReplyNodeConfig } from "../types";
import { cardWaits, nodeCards, templateWaits } from "./helpers";
import { type AdminClient, loadRunGraph, logEvent } from "./run";
import { UUID_RE, errorDetail } from "./commerce";
import { endRun, interpolateOptionalVars, interpolateVars, scheduleDelay, scheduleReplyTimeout, textUnlessNoPick, textValues } from "./control";
import { LIMIT_WAIT_VAR, limitWaitMark } from "../limit-wait";
import { BlankMessageError } from "@/lib/instagram/errors";
import { skipOpener } from "./opener";
import { divertSendFailure } from "./send-failure";
import { flowSendFailurePathEnabled } from "../send-failure-flag";
import { BACKUP_SMS_REASON, sendFailureNext } from "../send-failure-port";
import { advanceCurrentNodeKey } from "../engine";
import { nodeWordings, pickWording, privateReplyIntentKey, recordWordingSend } from "../wordings";
import { withIntentVariant } from "@/lib/jobs/intent-variant";

export async function sendButtonsAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced"; node_key: string }> {
  const cfg = node.config as unknown as SendButtonsNodeConfig;
  // Every customer-visible string is interpolated against run.vars —
  // same treatment send_message / collect_input already get (#553).
  // `reply_id` is deliberately NOT interpolated: it is the routing key
  // matchReplyId compares the tapped button against, so it must reach
  // Meta byte-for-byte as authored. Interpolation can push a title past
  // Meta's 20-char cap; meta-api's validator throws a descriptive error
  // and the caller logs it — we never truncate silently.
  const ws = await textValues(run, JSON.stringify(cfg));
  const intentKey = `flow:${run.id}:${node.node_key}:${run.transition_seq ?? 0}:${run.reprompt_count}`;
  // Instagram and Messenger with link buttons: a button template (real buttons; a link tap does not continue the run).
  const links = Array.isArray(cfg.link_buttons) ? cfg.link_buttons : [];
  if (links.length && ["instagram", "messenger"].includes(await runChannel(run))) {
    const text = [cfg.header_text, cfg.text, cfg.footer_text].map((part) => (part ? interpolateVars(part, run.vars, ws).trim() : ""))
      .filter(Boolean).join("\n\n");
    // Stage 5: with track_clicks, each link goes out as its own /r/<token> (one per run, step and slot).
    const urls = await Promise.all(links.map((b, i) => (cfg.track_clicks ? trackedUrl(run, node.node_key, `link:${i}`, b.url) : b.url)));
    const buttons: IgTemplateButton[] = [
      ...cfg.buttons.map((b) => ({ type: "postback" as const, title: interpolateVars(b.title, run.vars, ws), payload: b.reply_id })),
      ...links.map((b, i) => ({ type: "web_url" as const, title: interpolateVars(b.title, run.vars, ws), url: urls[i] })),
    ];
    const sent = await flowSend(run, intentKey, { kind: "button_template", args: {
      accountId: run.account_id, conversationId: run.conversation_id!, text, buttons,
    } });
    await logEvent(db, run.id, "message_sent", node.node_key, { node_type: "send_buttons", whatsapp_message_id: sent.whatsapp_message_id });
    await rememberPrompt(db, run, sent.whatsapp_message_id);
    return { outcome: "advanced", node_key: node.node_key };
  }
  const { whatsapp_message_id } = await flowSend(run, intentKey, { kind: "buttons", menu: true, args: {
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    bodyText: interpolateVars(cfg.text, run.vars, ws),
    headerText: interpolateOptionalVars(cfg.header_text, run.vars, ws),
    footerText: interpolateOptionalVars(cfg.footer_text, run.vars, ws),
    buttons: cfg.buttons.map((b) => ({
      id: b.reply_id,
      title: interpolateVars(b.title, run.vars, ws),
    })),
  } });
  await logEvent(db, run.id, "message_sent", node.node_key, {
    node_type: "send_buttons",
    whatsapp_message_id,
  });
  // Look up our internal message id so we can stash it on the run.
  // Cheap — indexed on `messages.message_id`.
  const { data: msg } = await db
    .from("messages")
    .select("id")
    .eq("message_id", whatsapp_message_id)
    .maybeSingle();
  await db
    .from("flow_runs")
    .update({
      last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
    })
    .eq("id", run.id);
  return { outcome: "advanced", node_key: node.node_key };
}

export async function sendListAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced"; node_key: string }> {
  const cfg = node.config as unknown as SendListNodeConfig;
  // See sendButtonsAndSuspend — interpolate every visible string,
  // never the row `reply_id`.
  const ws = await textValues(run, JSON.stringify(cfg));
  const { whatsapp_message_id } = await flowSend(run, `flow:${run.id}:${node.node_key}:${run.transition_seq ?? 0}:${run.reprompt_count}`, { kind: "list", args: {
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    bodyText: interpolateVars(cfg.text, run.vars, ws),
    buttonLabel: interpolateVars(cfg.button_label, run.vars, ws),
    headerText: interpolateOptionalVars(cfg.header_text, run.vars, ws),
    footerText: interpolateOptionalVars(cfg.footer_text, run.vars, ws),
    sections: cfg.sections.map((s) => ({
      title: interpolateOptionalVars(s.title, run.vars, ws),
      rows: s.rows.map((r) => ({
        id: r.reply_id,
        title: interpolateVars(r.title, run.vars, ws),
        description: interpolateOptionalVars(r.description, run.vars, ws),
      })),
    })),
  } });
  await logEvent(db, run.id, "message_sent", node.node_key, {
    node_type: "send_list",
    whatsapp_message_id,
  });
  const { data: msg } = await db
    .from("messages")
    .select("id")
    .eq("message_id", whatsapp_message_id)
    .maybeSingle();
  await db
    .from("flow_runs")
    .update({
      last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
    })
    .eq("id", run.id);
  return { outcome: "advanced", node_key: node.node_key };
}

/** Stashes the prompt's message row on the run so the inbox can quote what the customer answers. */
export async function rememberPrompt(db: AdminClient, run: FlowRunRow, providerMessageId: string): Promise<void> {
  const { data: msg } = await db.from("messages").select("id").eq("message_id", providerMessageId).maybeSingle();
  await db.from("flow_runs").update({ last_prompt_message_id: (msg as { id: string } | null)?.id ?? null }).eq("id", run.id);
}

/**
 * A node's cards as Graph cards. Visible text is interpolated like every other
 * step; links and postback ids go out exactly as authored (a postback carries
 * its reply_id, which routes the tap).
 */
export function graphCards(cards: IgCard[], vars: Record<string, unknown>, ws: Record<string, string>,
  /** The URL each link or buy button goes out with, by `<card>:<button>`; null drops the button. Absent: as authored. */
  urls: ReadonlyMap<string, string | null> = new Map()): IgGenericCard[] {
  return cards.map((card, ci) => ({
    title: interpolateVars(card.title, vars, ws),
    ...(card.subtitle ? { subtitle: interpolateVars(card.subtitle, vars, ws) } : {}),
    ...(card.image_url ? { imageUrl: card.image_url } : {}),
    ...(card.default_url ? { defaultUrl: card.default_url } : {}),
    ...(card.buttons?.length ? {
      buttons: card.buttons.flatMap((b, bi): IgTemplateButton[] => {
        const url = urls.get(`${ci}:${bi}`);
        if (b.type === "buy") return url ? [{ type: "web_url", title: interpolateVars(b.title, vars, ws), url }] : [];
        if (b.type === "web_url") return url === null ? [] : [{ type: "web_url", title: interpolateVars(b.title, vars, ws), url: url ?? b.url }];
        return [{ type: "postback", title: interpolateVars(b.title, vars, ws), payload: b.reply_id }];
      }),
    } : {}),
  }));
}

/**
 * The URL each card button goes out with (Stage 5): a buy button gets its
 * checkout link (lib/flows/buy-button.ts; none: the button is dropped and an
 * event logged), and with track_clicks a link button gets its /r/<token>
 * (lib/flows/link-tracking.ts). Slots are `card:<i>:button:<j>`, stable per
 * run and step, so a re-send reuses the same link.
 */
export async function cardButtonUrls(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, cards: IgCard[]): Promise<Map<string, string | null>> {
  const urls = new Map<string, string | null>();
  const track = node.config.track_clicks === true;
  for (const [ci, card] of cards.entries()) {
    for (const [bi, button] of (card.buttons ?? []).entries()) {
      const slot = `card:${ci}:button:${bi}`;
      if (button.type === "buy") {
        const url = await buyButtonUrl(run, node.node_key, slot, button);
        if (!url) await logEvent(db, run.id, "error", node.node_key, { reason: "buy_button_unavailable", slot });
        urls.set(`${ci}:${bi}`, url);
      } else if (button.type === "web_url" && track) {
        urls.set(`${ci}:${bi}`, await trackedUrl(run, node.node_key, slot, button.url));
      }
    }
  }
  return urls;
}

/** Sends a send_card / send_gallery step (Instagram and Messenger) under the step's intent key. */
export async function sendCards(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<string> {
  const cards = nodeCards(node);
  const ws = await textValues(run, JSON.stringify(cards));
  const urls = await cardButtonUrls(db, run, node, cards);
  const { whatsapp_message_id } = await flowSend(run, `flow:${run.id}:${node.node_key}:${run.transition_seq ?? 0}:${run.reprompt_count}`, {
    kind: "cards", args: { accountId: run.account_id, conversationId: run.conversation_id!, cards: graphCards(cards, run.vars, ws, urls) },
  });
  await logEvent(db, run.id, "message_sent", node.node_key, { node_type: node.node_type, cards: cards.length, whatsapp_message_id });
  if (cardWaits(node)) await rememberPrompt(db, run, whatsapp_message_id);
  return whatsapp_message_id;
}

/**
 * An ig_private_reply step: the first message to the commenter, sent as the
 * comment's one private reply (private-reply.ts: 7-day window, hourly guard,
 * intent ig_private_reply:<comment id>). With an opt-in label the message
 * carries one quick reply whose payload names this run and step, and the run
 * waits for it (handleReplyForActiveRun); without one it moves on at once.
 * Held back by the hourly guard or a Meta throttle, the step waits
 * PRIVATE_REPLY_RETRY_MS and runs again (the intent key makes that safe); held
 * back by the owner's own limit (igp-b) it waits for the slot it reserved. Any
 * other outcome ends the run with a reason; nothing here logs text. Refused by
 * Meta, the trigger's backup public reply goes first (igp-c).
 */
export async function runPrivateReplyStep(db: AdminClient, run: FlowRunRow, node: FlowNodeRow):
  Promise<{ next: string; outcome?: undefined } | { next: null; outcome: "advanced" | "completed" }> {
  const cfg = node.config as unknown as IgPrivateReplyNodeConfig;
  const eventId = commentEventOf(run);
  const fail = async (reason: string) => {
    await logEvent(db, run.id, "error", node.node_key, { reason });
    await endRun(db, run.id, "failed", reason);
    return { next: null, outcome: "completed" as const };
  };
  // Backlog 254: the chat is open already, so the content goes straight away.
  const skipTo = await skipOpener(db, run, node);
  if (skipTo) return { next: skipTo };
  // v2.4-i: one of the step's wordings, kept the same on a retry of the same intent (only `text` when off). A card uses none, so it takes no turn.
  const wordings = openerCard(run, cfg) ? [cfg.text] : nodeWordings(cfg);
  const flowKey = `flow:${run.id}:${node.node_key}:${run.transition_seq ?? 0}:${run.reprompt_count}`;
  let pick: { text: string; index: number | null };
  let intentKey: string | null = null;
  try {
    intentKey = wordings.length > 1 ? (eventId ? await privateReplyIntentKey(run.account_id, eventId) : flowKey) : null;
    pick = await pickWording({ accountId: run.account_id, flowId: run.flow_id, nodeKey: node.node_key, intentKey, wordings });
  } catch {
    return fail("private_reply_failed");
  }
  const ws = await textValues(run, JSON.stringify([pick.text, cfg.opt_in_label ?? ""]));
  const label = cfg.opt_in_label?.trim() ? interpolateVars(cfg.opt_in_label, run.vars, ws).trim() : "";
  // Stage 5: a flow that also starts from a message (a keyword next to a comment
  // trigger) reaches this step without a comment. It then goes out as an
  // ordinary message through flowSend (the 24-hour window is re-checked there),
  // with the opening button as a quick reply, and waits for it the same way.
  if (eventId && instagramLimitProtectionEnabled() && !interpolateVars(pick.text, run.vars, ws).trim()) {
    await divertSendFailure(db, run, node, new BlankMessageError());
  }
  if (!eventId) return withIntentVariant(flowKey, pick.index, () => sendPrivateReplyAsMessage(db, run, node, interpolateVars(pick.text, run.vars, ws), label, pick.index));
  let quickReplies: QuickReply[] | undefined;
  try {
    quickReplies = label ? [{ title: label, payload: encodePostback({ kind: "opt_in", runId: run.id, nodeKey: node.node_key }) }] : undefined;
  } catch {
    return fail("private_reply_invalid");
  }
  let outcome: string;
  const held: { until?: Date } = {};
  try {
    outcome = await withIntentVariant(intentKey ?? "", pick.index, () => sendCommentPrivateReply({ accountId: run.account_id, eventId, runId: run.id, text: interpolateVars(pick.text, run.vars, ws), quickReplies,
      onLimitWait: (until) => { held.until = until; } }));
  } catch (err) {
    await logEvent(db, run.id, "error", node.node_key, { reason: "private_reply_failed", detail: errorDetail(err) });
    await endRun(db, run.id, "failed", "private_reply_failed");
    return { next: null, outcome: "completed" };
  }
  // Another worker has this run and skipped the opener (backlog 254): the run is its own to finish.
  if (outcome === "noop") return { next: null, outcome: "advanced" };
  if (outcome === "rate_limited" || outcome === "throttled") {
    // With owner limits on (igp-b) waiting for the next hour is normal, not a failed step.
    // Nor is waiting for a limit of Instagram with the limit protection on (backlog 262).
    const waiting = instagramLimitProtectionEnabled() || (outcome === "rate_limited" && instagramOwnerLimitsEnabled());
    // Still the same wait when the timer of a limit wait has just moved the run on by one: logged once.
    const again = waiting && run.vars?.[LIMIT_WAIT_VAR] === limitWaitMark(run.id, (run.transition_seq ?? 0) - 1);
    if (!again) await logEvent(db, run.id, waiting ? "limit_reached" : "error", node.node_key, { reason: `private_reply_${outcome}` });
    const waitMs = held.until ? Math.max(1000, held.until.getTime() - Date.now()) : PRIVATE_REPLY_RETRY_MS;
    const scheduled = await scheduleDelay(db, run, node, Math.ceil(waitMs / 1000), waiting);
    return { next: null, outcome: scheduled === "failed" ? "completed" : "advanced" };
  }
  if (outcome === "refused") {
    await postBackupReply(db, run, node, eventId);
    return fail("private_reply_rejected"); // The stored status, so end reasons and replay stay as they were.
  }
  if (outcome !== "sent" && outcome !== "unknown") return fail(`private_reply_${outcome}`);
  // Unified Login: the send may have moved the run to the commenter's DM conversation
  // (adoptCommenterIgsid); later steps and the reply wait use where it lives now.
  if (outcome === "sent") await refreshRunThread(db, run);
  // 'unknown' may have reached the commenter: never re-sent, and the run carries on as if it had.
  await logEvent(db, run.id, "message_sent", node.node_key, { node_type: "ig_private_reply", outcome, ...(pick.index !== null ? { wording: pick.index } : {}) });
  if (outcome === "sent") await recordWordingSend({ accountId: run.account_id, flowId: run.flow_id, nodeKey: node.node_key, index: pick.index });
  if (!label) {
    if (cfg.next_node_key) return { next: cfg.next_node_key };
    await endRun(db, run.id, "completed", "end_node");
    return { next: null, outcome: "completed" };
  }
  if (!(await advanceCurrentNodeKey(db, run, run.current_node_key, node.node_key))) {
    await logEvent(db, run.id, "error", node.node_key, { reason: "lost_race_during_advance" });
  } else {
    await scheduleReplyTimeout(db, run, node);
  }
  return { next: null, outcome: "advanced" };
}

/**
 * igp-c: Instagram refused the DM, so the trigger's backup public reply (if it
 * keeps one, and nobody replied on the Moderate page) is posted under the comment,
 * through the same once-per-comment intent and the account's own limits. An unclear result is never sent again.
 * The text is the trigger's own, never interpolated (only {{username}}, where it is posted). A failure is logged and
 * never changes how the run ends; an error while posting may follow a reply Meta
 * accepted, so it is logged as unknown, not failed.
 */
async function postBackupReply(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, eventId: string): Promise<void> {
  if (!instagramBackupPublicReplyEnabled()) return;
  let outcome = "failed";
  try {
    const { flow } = await loadRunGraph(db, run);
    const replies = flow ? backupReplies(effectiveTriggers(flow), run.vars, validCommentReply, igPublicReplyV2Enabled()) : [];
    if (!replies.length || (await staffReplied(run.account_id, eventId))) return;
    outcome = "unknown";
    outcome = await postCommentPublicReply(run.account_id, eventId, replies);
  } catch {
    // The outcome of the stage that threw.
  }
  if (outcome === "posted") await logEvent(db, run.id, "message_sent", node.node_key, { node_type: "ig_backup_reply" });
  // v2.4-a: a DM-only catch-up comment: the admin's choice, not a limit, so nothing is logged.
  else if (outcome !== "capped_catchup") await logEvent(db, run.id, outcome.startsWith("capped_") ? "limit_reached" : "error", node.node_key, { reason: `backup_reply_${outcome}` });
}

/** Reloads the run's contact and conversation (a private reply may have moved it); the in-memory row follows. */
async function refreshRunThread(db: AdminClient, run: FlowRunRow): Promise<void> {
  const { data, error } = await db.from("flow_runs").select("contact_id, conversation_id")
    .eq("account_id", run.account_id).eq("id", run.id).maybeSingle();
  if (error || !data) return;
  const row = data as Pick<FlowRunRow, "contact_id" | "conversation_id">;
  run.contact_id = row.contact_id;
  run.conversation_id = row.conversation_id;
}

/** Backlog 254: the picture card that goes instead of the opener's text. A private reply to a comment is always text: Meta documents nothing else for it. */
const openerCard = (run: FlowRunRow, cfg: IgPrivateReplyNodeConfig) =>
  (!commentEventOf(run) && cfg.opt_in_label?.trim() && cfg.opener === "card" && cfg.card?.title?.trim() && igCommentSellingEnabled() ? cfg.card : null);

/** An ig_private_reply step in a run that did not start from a comment (Stage 5): an ordinary message. */
export async function sendPrivateReplyAsMessage(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, text: string, label: string, wording: number | null = null):
  Promise<{ next: string; outcome?: undefined } | { next: null; outcome: "advanced" | "completed" }> {
  const cfg = node.config as unknown as IgPrivateReplyNodeConfig;
  const key = `flow:${run.id}:${node.node_key}:${run.transition_seq ?? 0}:${run.reprompt_count}`;
  const base = { accountId: run.account_id, userId: run.user_id, conversationId: run.conversation_id!, contactId: run.contact_id! };
  // An ordinary DM needs the 24-hour window (the advance loop does not check it for this step type).
  const open = run.conversation_id ? await withTenant({ accountId: run.account_id, role: "owner" },
    (tx) => instagramAutomatedWindowOpen(tx, run.account_id, run.conversation_id!, new Date(), run.id), getWorkerPrisma()) : false;
  if (!open) {
    await logEvent(db, run.id, "error", node.node_key, { reason: "window_closed", node_type: node.node_type });
    await endRun(db, run.id, "cancelled", "window_closed");
    return { next: null, outcome: "completed" };
  }
  try {
    const payload = label ? encodePostback({ kind: "opt_in", runId: run.id, nodeKey: node.node_key }) : "";
    const card = label ? openerCard(run, cfg) : null;
    const sent = card
      ? await flowSend(run, key, { kind: "cards", args: { accountId: run.account_id, conversationId: run.conversation_id!,
        cards: graphCards([{ title: card.title, subtitle: card.subtitle, image_url: card.image_url, buttons: [{ type: "postback", title: label, reply_id: payload, next_node_key: "" }] }],
          run.vars, await textValues(run, JSON.stringify(card))) } })
      : label
      ? await flowSend(run, key, { kind: "buttons", args: { ...base, bodyText: text, buttons: [{ id: payload, title: label }] } })
      : await flowSend(run, key, { kind: "text", args: { ...base, text } });
    await logEvent(db, run.id, "message_sent", node.node_key, { node_type: "ig_private_reply", as_message: true, whatsapp_message_id: sent.whatsapp_message_id, ...(wording !== null ? { wording } : {}) });
    await recordWordingSend({ accountId: run.account_id, flowId: run.flow_id, nodeKey: node.node_key, index: wording });
  } catch (err) {
    await divertSendFailure(db, run, node, err);
    await logEvent(db, run.id, "error", node.node_key, { reason: "private_reply_message_failed", detail: errorDetail(err) });
    await endRun(db, run.id, "failed", "private_reply_message_failed");
    return { next: null, outcome: "completed" };
  }
  if (!label) {
    if (cfg.next_node_key) return { next: cfg.next_node_key };
    await endRun(db, run.id, "completed", "end_node");
    return { next: null, outcome: "completed" };
  }
  if (!(await advanceCurrentNodeKey(db, run, run.current_node_key, node.node_key))) {
    await logEvent(db, run.id, "error", node.node_key, { reason: "lost_race_during_advance" });
  } else {
    await scheduleReplyTimeout(db, run, node);
  }
  return { next: null, outcome: "advanced" };
}

/** The comment event a comment-started run answers (set by startCommentFlow), or null. */
export function commentEventOf(run: Pick<FlowRunRow, "vars">): string | null {
  const id = run.vars?.ig_comment_event_id;
  return typeof id === "string" && UUID_RE.test(id) ? id : null;
}

/**
 * Sends the node's template. Each quick reply carries its reply_id as
 * payload so the tap routes reliably. Meta rejects empty parameters, so
 * a value that interpolates to nothing is sent as "-".
 */
/**
 * WhatsApp-only sends (templates, appointment lists) refuse an Instagram or website chat run
 * BEFORE dispatchOnce, so no outbound intent is ever claimed for them. The main
 * loop already routes these node types away on Instagram; this also covers the
 * resume paths (a waiting appointment step answered later) that skip it.
 */
export async function assertWhatsAppRun(run: FlowRunRow): Promise<void> {
  if ((await runChannel(run)) !== "whatsapp") throw new NoNumberError("other_channel");
}

/** The outbound intent of a send_template step; also the name of its weekly-limit slot. */
const flowTemplateIntentKey = (run: FlowRunRow, node: FlowNodeRow) =>
  `flow:${run.id}:${node.node_key}:${run.transition_seq ?? 0}:${run.reprompt_count}`;

/** ie-a: whether the step's template may go out now (quiet hours, weekly limit; lib/send-guard). */
export async function flowTemplateGuard(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<SendGuardVerdict> {
  const allow: SendGuardVerdict = { kind: "allow", reserved: false };
  if (!sendGuardEnabled() || !run.contact_id || (await runChannel(run)) !== "whatsapp") return allow;
  const cfg = node.config as unknown as SendTemplateNodeConfig;
  const { row } = await resolveTemplateRow(db, run.account_id, cfg.template_name, cfg.language);
  const key = flowTemplateIntentKey(run, node);
  const verdict = await checkSendGuard({ accountId: run.account_id, contactId: run.contact_id, category: row?.category, key, source: "flow" });
  if (verdict.kind === "allow") return verdict;
  // A worker that died after the send runs this step again. Waiting (or skipping) would move the run on and give the step
  // a new intent, so the person would get it twice: an attempt already made is always answered by its own intent.
  const tried = await withTenant({ accountId: run.account_id, role: "owner" }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM outbound_intents WHERE account_id=${run.account_id}::uuid AND idempotency_key=${`${run.account_id}:${key}`}`, getWorkerPrisma());
  return tried.length ? allow : verdict;
}

/** After the step failed: its weekly-limit slot is free again when the send was never tried. */
export const releaseUntriedTemplate = (run: FlowRunRow, node: FlowNodeRow) => releaseUntried(run.account_id, flowTemplateIntentKey(run, node));

/**
 * v2.3-d: the step's backup SMS, after its template was accepted or refused. True: a backup stands in for a refused template and the run goes on
 * as after a normal send. A connected Failed path answers a refusal itself, so the backup never does then; a failure that Meta reports later can
 * only start the backup, because the run has moved on. A job that runs the step again after a crash finds the backup and goes the same way.
 */
async function backUpTemplate(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, outcome: WhatsAppOutcome): Promise<boolean> {
  const cfg = node.config as unknown as SendTemplateNodeConfig;
  if (!cfg.fallback_rule || !run.contact_id) return false;
  const refused = "error" in outcome;
  if (refused && sendFailureNext(node) && flowSendFailurePathEnabled()) return false;
  const key = flowTemplateIntentKey(run, node);
  const started = await backUpSend({ accountId: run.account_id, kind: "flow", sourceKey: key, sourceId: run.id, contactId: run.contact_id }, outcome,
    async () => ({
      stored: cfg.fallback_rule,
      marketing: countsAsMarketing((await resolveTemplateRow(db, run.account_id, cfg.template_name, cfg.language)).row?.category),
      lookup: async (rule) => {
        const ws = await textValues(run, JSON.stringify(rule.steps.map((s) => s.values)));
        // An empty value refuses that SMS or email (missing_value).
        return (v) => (v.type === "static" ? textUnlessNoPick(v.value, run.vars, ws) : "");
      },
    }));
  if (started || !refused) return started;
  const found = await withTenant({ accountId: run.account_id, role: "owner" }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM message_fallbacks WHERE account_id=${run.account_id}::uuid AND source_key=${key}`, getWorkerPrisma()).catch(() => []);
  return found.length > 0;
}

/** False: the template surely did not arrive and its backup SMS stands in, so nobody will tap a button. */
export async function sendTemplateNode(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<boolean> {
  await assertWhatsAppRun(run);
  const cfg = node.config as unknown as SendTemplateNodeConfig;
  const raw = cfg.body_params ?? [];
  const ws = await textValues(run, JSON.stringify([raw, cfg.card_params ?? [], cfg.coupon_code ?? ""]));
  const params = raw.map((p) => interpolateVars(p, run.vars, ws).trim() || "-");
  const buttonParams = Object.fromEntries((cfg.buttons ?? []).map((b) => [b.index, b.reply_id]));
  const intentKey = flowTemplateIntentKey(run, node);
  const flowTokens = await templateFormTokens(db, run, cfg, formReportsEnabled() ? `${intentKey}:form-sessions` : undefined);
  const sent = await sendTemplateOnce(intentKey, {
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    templateName: cfg.template_name,
    language: cfg.language,
    params,
    messageParams: {
      body: params,
      buttonParams,
      ...flowTemplateSendExtras(cfg, (s) => interpolateVars(s, run.vars, ws)),
      flowTokens,
    },
  }).catch(async (error: unknown) => {
    if (await backUpTemplate(db, run, node, { error })) return null;
    throw error;
  });
  if (sent) {
    await linkFormSends(run.account_id, flowTokens, sent.whatsapp_message_id);
    await logEvent(db, run.id, "message_sent", node.node_key, { node_type: "send_template", whatsapp_message_id: sent.whatsapp_message_id });
    await backUpTemplate(db, run, node, { messageId: sent.whatsapp_message_id });
  } else await logEvent(db, run.id, "error", node.node_key, { reason: BACKUP_SMS_REASON, node_type: "send_template" });
  if (!templateWaits(node.config)) return !!sent;
  const { data: msg } = sent ? await db.from("messages").select("id").eq("message_id", sent.whatsapp_message_id).maybeSingle() : { data: null };
  await db
    .from("flow_runs")
    .update({ last_prompt_message_id: (msg as { id: string } | null)?.id ?? null })
    .eq("id", run.id);
  return !!sent;
}

/**
 * Why the run's contact must not get a template (opted out or blocked), or
 * null. Read fresh each time: a STOP can arrive while the run waits. A template is always a marketing send here;
 * the workspace's stronger opt-out (v1.1-i) is applied by the sender itself.
 */
export function templateSuppression(db: AdminClient, run: FlowRunRow): Promise<string | null> {
  return templateConsentRefusal(db, run.account_id, run.contact_id);
}

/**
 * Form sessions for the template's FLOW buttons, if it has any (see templateFlowTokens). With `intentKey` a repeated step gets the
 * sessions of its first try, so the message that went out is linked to the session it carried (backlog 180).
 */
export async function templateFormTokens(db: AdminClient, run: FlowRunRow, cfg: SendTemplateNodeConfig, intentKey?: string): Promise<Record<number, string> | undefined> {
  let query = db.from("message_templates").select("buttons").eq("account_id", run.account_id).eq("name", cfg.template_name);
  if (cfg.language) query = query.eq("language", cfg.language);
  const { data } = await query.limit(1);
  const buttons = (data as Array<{ buttons: Array<{ type: string; flow_id?: string }> | null }> | null)?.[0]?.buttons;
  return templateFlowTokens({ accountId: run.account_id, buttons, contactId: run.contact_id, conversationId: run.conversation_id, flowRunId: run.id,
    ...(intentKey ? { intentKey } : {}) });
}
