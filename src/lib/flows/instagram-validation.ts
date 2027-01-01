// Publish checks for the Stage 2 Instagram triggers and steps (validate.ts
// calls these). Pure and client-safe, like validate.ts: the builder shows the
// same issues the server refuses on publish. Limits come from
// src/lib/instagram/graph-limits.ts (what graph.ts enforces before a request)
// and IG_TRIGGER_LIMITS, so publish and send never disagree.
//
// Comment flows (ig_comment, and from Stage 3 ig_live_comment): every path from the entry reaches exactly one
// ig_private_reply before any other step that messages the customer (Meta
// allows one private reply per comment, and nothing else until the person
// answers). Only tags, fields, conditions, agent assignment, API calls and the
// public comment reply may come first. The private reply itself takes no
// delay, and without an opening button no direct message may follow it.
import { getT } from "@/lib/i18n/translate";
import { hasKeywords, hasUsernameToken, stillReplyWithoutUsername, usesCommentMatchV2 } from "@/lib/instagram/comment-matching";
import { INSTAGRAM_LIMITS, charLength, utf8Bytes, validCommentReply, validHttpsUrl } from "@/lib/instagram/graph-limits";
import { scopeIncludes } from "@/lib/channels/capabilities";
import { isRefKey } from "@/lib/instagram/ref-links";
import { CAPTION_CODE_PATTERN, DEFAULT_REPLY_DAYS_MAX, FLOW_TRIGGER_LIMITS, FOLLOW_TRIES_MAX, IG_COMMENT_FREQUENCIES, IG_PROFILE_FACTS, IG_PUBLIC_REPLY_WHEN, IG_TRIGGER_LIMITS, startsFromComment, defaultReplyDays, type FlowChannelScope, type FlowTriggerType } from "./types";

/** v2.4-d: code_after as toISOString writes it. */
const CODE_AFTER_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY_MS = 24 * 60 * 60 * 1000;
import { followMaxTries, isFollowGate } from "./conditions";
import { effectiveTriggers, effectiveTriggerTypes } from "./flow-triggers";
import { wordingIssues } from "./wording-rules";

const tTriggers = getT("Flows.triggers");
const tNodes = getT("Flows.nodes");
const tFlows = getT("Validation.flows");

export interface IgIssue {
  severity: "error" | "warning";
  scope: "flow" | "trigger" | "node";
  node_key?: string;
  field?: string;
  message: string;
}

interface NodeInput {
  node_key: string;
  node_type: string;
  config: Record<string, unknown>;
}

/**
 * Steps that message the customer in the DM thread, so an Instagram run checks
 * the 24-hour window before each one (engine.ts). The rest touch no thread
 * (logic, tags, the public comment reply) or follow their own window (the
 * private reply answers the comment, within 7 days of it).
 */
const NO_DM_STEPS: ReadonlySet<string> = new Set([
  "start", "condition", "set_tag", "set_attribute", "api_request", "assign_agent", "connect_flow", "conversion_event",
  "handoff", "end", "ig_comment_reply", "ig_private_reply",
  // An SMS goes to the phone number, whatever the chat's window (v2.3-b).
  "send_sms",
  // Stage 5 logic steps send nothing themselves (the step after a smart delay is checked when it runs).
  "actions", "randomizer", "smart_delay", "google_sheets",
]);
export function needsMessagingWindow(nodeType: string): boolean {
  return !NO_DM_STEPS.has(nodeType);
}

/** Steps a comment flow may run before its private reply. */
const BEFORE_PRIVATE_REPLY: ReadonlySet<string> = new Set([
  "start", "condition", "set_tag", "set_attribute", "api_request", "assign_agent", "ig_comment_reply",
  // Stage 5: logic that sends nothing (a smart delay is not one of them: use the trigger's reply delay).
  "actions", "randomizer", "google_sheets",
]);

const IG_ID = /^\d{1,32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = ["contains", "exact"];
const COMMENT_MODES = [...MODES, "word", "starts_with"];
const FREQUENCIES = ["every_time", "once_per_24h"];

const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");

/** A keyword list fits: at most `max` words, each at most IG_TRIGGER_LIMITS.keywordChars. */
const keywordsFit = (value: unknown): boolean => value === undefined || (stringList(value) &&
  value.length <= IG_TRIGGER_LIMITS.keywords && value.every((k) => charLength(k) <= IG_TRIGGER_LIMITS.keywordChars));

/**
 * v3.3-a: what a comment automation may use, given by the server (instagram/comment-publish.ts) and the builder. Without
 * it, or while a switch is off, the rules are the ones from before v3.3-a: two keyword modes, at most 3 wordings.
 */
export interface CommentPublishContext {
  /** IG_COMMENT_MATCH_V2_ENABLED */
  matchV2?: boolean;
  /** IG_PUBLIC_REPLY_V2_ENABLED */
  replyV2?: boolean;
  /** v3.3-b, IG_DEFAULT_REPLY_V2_ENABLED and IG_FOLLOW_GATE_V2_ENABLED. When false, their options get a warning, never an error: they act as before. */
  defaultReplyV2?: boolean;
  followGateV2?: boolean;
  /** Fewest different wordings per Instagram account id; an account that is not listed has no rule. Server only. */
  minWordings?: Readonly<Record<string, number>>;
}

/** The most wordings any of the triggers' accounts asks for. A trigger without an account listens on every one. */
function leastWordings(comments: CommentPublishContext, triggers: readonly Record<string, unknown>[]): number {
  const all = Object.values(comments.minWordings ?? {});
  return Math.max(1, ...triggers.flatMap((config) => typeof config.instagram_account_id === "string"
    ? comments.minWordings?.[config.instagram_account_id] ?? 1 : all));
}

/** v3.3-a: the wordings of a trigger or a "Reply to comment" step, already within their number and length. */
function publicReplyProblem(replies: readonly string[], comments: CommentPublishContext, triggers: readonly Record<string, unknown>[]): string | null {
  if (!comments.replyV2) return replies.some(hasUsernameToken) ? tTriggers("igComment.publicReplyUsernameOff") : null;
  if (!replies.every((reply) => stillReplyWithoutUsername(reply, validCommentReply))) return tTriggers("igComment.publicReplyOnlyUsername");
  const min = leastWordings(comments, triggers);
  return new Set(replies.map((reply) => reply.trim())).size < min ? tTriggers("igComment.publicRepliesMinimum", { min }) : null;
}

const maxWordings = (comments: CommentPublishContext): number =>
  comments.replyV2 ? IG_TRIGGER_LIMITS.publicRepliesV2 : IG_TRIGGER_LIMITS.publicReplies;

/**
 * Trigger config checks for the Stage 2 triggers; other triggers get none here. `adCommentsEnabled` is
 * IG_AD_COMMENTS_ENABLED, given by the server: when false, an "any of my ads" trigger is refused.
 */
export function igTriggerIssues(triggerType: FlowTriggerType, config: Record<string, unknown>, adCommentsEnabled?: boolean,
  comments: CommentPublishContext = {}): IgIssue[] {
  const issues: IgIssue[] = [];
  const at = (field: string, message: string, severity: IgIssue["severity"] = "error") => issues.push({ severity, scope: "trigger", field: `trigger_config.${field}`, message });
  const warn = (field: string, message: string) => at(field, message, "warning");
  // Stage 5: "wait before replying" on comment triggers, 0 to 10 minutes (whole seconds).
  if ((triggerType === "ig_comment" || triggerType === "ig_live_comment" || triggerType === "ig_shared_post") && config.reply_delay_seconds !== undefined) {
    const delay = config.reply_delay_seconds;
    if (typeof delay !== "number" || !Number.isInteger(delay) || delay < 0 || delay > FLOW_TRIGGER_LIMITS.replyDelaySecondsMax)
      at("reply_delay_seconds", tTriggers("replyDelay.invalid"));
  }
  if (triggerType === "ig_comment") {
    if (config.instagram_account_id !== undefined && (typeof config.instagram_account_id !== "string" || !UUID.test(config.instagram_account_id)))
      at("instagram_account_id", tTriggers("igComment.badAccount"));
    const scope = config.post_scope;
    if (scope !== "any" && scope !== "specific" && scope !== "next" && scope !== "caption_code" && scope !== "ad") at("post_scope", tTriggers("igComment.badPostScope"));
    if (config.comment_frequency !== undefined && !(IG_COMMENT_FREQUENCIES as readonly unknown[]).includes(config.comment_frequency))
      at("comment_frequency", tTriggers("igComment.badCommentFrequency"));
    // v2.4-c: "any of my ads" is stored as post_scope 'ad' with any_ad, a scope code from before v2.4-c reads as no match.
    // It cannot go live while IG_AD_COMMENTS_ENABLED is off.
    if (config.any_ad !== undefined && typeof config.any_ad !== "boolean") at("any_ad", tTriggers("igComment.badAnyAd"));
    if ((config.any_ad === true) !== (scope === "ad")) at("any_ad", tTriggers("igComment.anyAdNeedsAnyPost"));
    else if (config.any_ad === true && adCommentsEnabled === false) at("any_ad", tTriggers("igComment.anyAdOff"));
    if (scope === "specific") {
      const ids = config.media_ids;
      if (!Array.isArray(ids) || ids.length === 0) at("media_ids", tTriggers("igComment.needsPosts"));
      else if (ids.length > IG_TRIGGER_LIMITS.mediaIds || ids.some((id) => typeof id !== "string" || !IG_ID.test(id)))
        at("media_ids", tTriggers("igComment.badPostIds", { max: IG_TRIGGER_LIMITS.mediaIds }));
    }
    if (scope === "next" && !(typeof config.next_after === "string" && Number.isFinite(Date.parse(config.next_after))))
      at("next_after", tTriggers("igComment.needsNextAfter"));
    // v2.4-d: no switch check here (the runtime and the editor gate it), so existing flows stay editable.
    if (scope === "caption_code") {
      if (typeof config.caption_code !== "string" || !CAPTION_CODE_PATTERN.test(config.caption_code))
        at("caption_code", tTriggers("igComment.needsCaptionCode"));
      // An ISO UTC time (the scheduler compares it as text) no more than a day ahead: a later one could never bind.
      const after = typeof config.code_after === "string" && CODE_AFTER_ISO.test(config.code_after) ? Date.parse(config.code_after) : NaN;
      if (!Number.isFinite(after) || after > Date.now() + DAY_MS)
        at("code_after", tTriggers("igComment.needsCaptionCode"));
    }
    if (config.resolved_media_id !== undefined && (typeof config.resolved_media_id !== "string" || !IG_ID.test(config.resolved_media_id)))
      at("resolved_media_id", tTriggers("igComment.badPostIds", { max: 1 }));
    for (const list of ["include_keywords", "include_keywords_2", "exclude_keywords"] as const) {
      const value = config[list];
      if (value !== undefined && (!stringList(value) || value.length > IG_TRIGGER_LIMITS.keywords))
        at(list, tTriggers("igComment.tooManyKeywords", { max: IG_TRIGGER_LIMITS.keywords }));
      else if (!keywordsFit(value)) at(list, tTriggers("igComment.keywordTooLong", { max: IG_TRIGGER_LIMITS.keywordChars }));
    }
    for (const mode of ["include_mode", "exclude_mode"] as const) {
      if (config[mode] !== undefined && !COMMENT_MODES.includes(config[mode] as string)) at(mode, tTriggers("igComment.badPostScope"));
    }
    // v3.3-a: such a trigger starts nothing while the switch is off, so it cannot go live then.
    if (config.include_typos !== undefined && typeof config.include_typos !== "boolean") at("include_typos", tTriggers("igComment.badKeywordMatch"));
    if (!comments.matchV2 && usesCommentMatchV2(config)) at("include_mode", tTriggers("igComment.commentMatchOff"));
    else if (config.include_mode === "exact" && hasKeywords(config.include_keywords) && hasKeywords(config.include_keywords_2))
      at("include_keywords_2", tTriggers("igComment.secondListExact"));
    const replies = config.public_replies;
    if (replies !== undefined) {
      if (!Array.isArray(replies) || replies.length > maxWordings(comments))
        at("public_replies", tTriggers("igComment.tooManyPublicReplies", { max: maxWordings(comments) }));
      else if (replies.some((r) => !validCommentReply(r)))
        at("public_replies", tTriggers("igComment.publicReplyTooLong", { max: INSTAGRAM_LIMITS.commentReplyChars }));
      else if (replies.length) {
        const problem = publicReplyProblem(replies, comments, [config]);
        if (problem) at("public_replies", problem);
      }
    }
    if (config.public_reply_when !== undefined && !(IG_PUBLIC_REPLY_WHEN as readonly unknown[]).includes(config.public_reply_when))
      at("public_reply_when", tTriggers("igComment.badPublicReplyWhen"));
    if (config.public_reply_when === "dm_refused" && (!Array.isArray(replies) || replies.length === 0))
      at("public_replies", tTriggers("igComment.needsBackupReply"));
  } else if (triggerType === "ig_story_reply") {
    const ids = config.story_ids;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > IG_TRIGGER_LIMITS.storyIds || ids.some((id) => typeof id !== "string" || !IG_ID.test(id))))
      at("story_ids", tTriggers("igStoryReply.badStoryIds", { max: IG_TRIGGER_LIMITS.storyIds }));
    if (!keywordsFit(config.keywords))
      at("keywords", tTriggers("igStoryReply.badKeywords", { max: IG_TRIGGER_LIMITS.keywords, chars: IG_TRIGGER_LIMITS.keywordChars }));
    if (config.match_mode !== undefined && !MODES.includes(config.match_mode as string))
      at("match_mode", tTriggers("igStoryReply.badKeywords", { max: IG_TRIGGER_LIMITS.keywords, chars: IG_TRIGGER_LIMITS.keywordChars }));
    if (config.reactions !== undefined && typeof config.reactions !== "boolean") at("reactions", tTriggers("igStoryReply.badStoryIds", { max: IG_TRIGGER_LIMITS.storyIds }));
  } else if (triggerType === "ig_live_comment") {
    if (config.instagram_account_id !== undefined && (typeof config.instagram_account_id !== "string" || !UUID.test(config.instagram_account_id)))
      at("instagram_account_id", tTriggers("igLiveComment.badAccount"));
    if (!keywordsFit(config.keywords))
      at("keywords", tTriggers("igLiveComment.badKeywords", { max: IG_TRIGGER_LIMITS.keywords, chars: IG_TRIGGER_LIMITS.keywordChars }));
    if (config.match_mode !== undefined && !MODES.includes(config.match_mode as string))
      at("match_mode", tTriggers("igLiveComment.badKeywords", { max: IG_TRIGGER_LIMITS.keywords, chars: IG_TRIGGER_LIMITS.keywordChars }));
  } else if (triggerType === "ig_ref") {
    if (config.instagram_account_id !== undefined && (typeof config.instagram_account_id !== "string" || !UUID.test(config.instagram_account_id)))
      at("instagram_account_id", tTriggers("igRef.badAccount"));
    const refs = config.refs;
    if (!Array.isArray(refs) || refs.length === 0) at("refs", tTriggers("igRef.needsKeys"));
    else if (refs.length > IG_TRIGGER_LIMITS.refs) at("refs", tTriggers("igRef.tooManyKeys", { max: IG_TRIGGER_LIMITS.refs }));
    else if (!refs.every(isRefKey)) at("refs", tTriggers("igRef.badKeys", { max: IG_TRIGGER_LIMITS.refs }));
    else if (new Set(refs.map((r) => r.toLowerCase())).size !== refs.length) at("refs", tTriggers("igRef.badKeys", { max: IG_TRIGGER_LIMITS.refs }));
  } else if (triggerType === "ig_story_mention") {
    if (!FREQUENCIES.includes(config.frequency as string)) at("frequency", tTriggers("igStoryMention.badFrequency"));
  } else if (triggerType === "ig_share_to_story") {
    if (config.instagram_account_id !== undefined && (typeof config.instagram_account_id !== "string" || !UUID.test(config.instagram_account_id)))
      at("instagram_account_id", tTriggers("igComment.badAccount"));
    if (!FREQUENCIES.includes(config.frequency as string)) at("frequency", tTriggers("igStoryMention.badFrequency"));
  } else if (triggerType === "ig_shared_post") {
    // left-c: absent = any post. An empty list is "chosen posts" with none chosen yet, which would start on every post.
    const ids = config.media_ids;
    if (Array.isArray(ids) && ids.length === 0) at("media_ids", tTriggers("igComment.needsPosts"));
    else if (ids !== undefined && (!Array.isArray(ids) || ids.length > IG_TRIGGER_LIMITS.mediaIds || ids.some((id) => typeof id !== "string" || !IG_ID.test(id))))
      at("media_ids", tTriggers("igComment.badPostIds", { max: IG_TRIGGER_LIMITS.mediaIds }));
    if (config.instagram_account_id !== undefined && (typeof config.instagram_account_id !== "string" || !UUID.test(config.instagram_account_id)))
      at("instagram_account_id", tTriggers("igComment.badAccount"));
    if (!FREQUENCIES.includes(config.frequency as string)) at("frequency", tTriggers("igStoryMention.badFrequency"));
  } else if (triggerType === "default_reply") {
    if (config.frequency !== undefined && !FREQUENCIES.includes(config.frequency as string)) at("frequency", tTriggers("igStoryMention.badFrequency"));
    if (config.instagram_account_id !== undefined && (typeof config.instagram_account_id !== "string" || !UUID.test(config.instagram_account_id)))
      at("instagram_account_id", tTriggers("igComment.badAccount"));
    // v3.3-b: a number of days is stored beside "once per 24 hours", which is what it means while the switch is off.
    if (config.every_days !== undefined) {
      if (defaultReplyDays(config) === null || config.frequency !== "once_per_24h") at("every_days", tTriggers("defaultReply.badEveryDays", { max: DEFAULT_REPLY_DAYS_MAX }));
      else if (comments.defaultReplyV2 === false) warn("every_days", tTriggers("defaultReply.everyDaysOff"));
    }
    if (config.skip_story_replies !== undefined && typeof config.skip_story_replies !== "boolean") at("skip_story_replies", tTriggers("defaultReply.badSkipStory"));
    else if (config.skip_story_replies === true && comments.defaultReplyV2 === false) warn("skip_story_replies", tTriggers("defaultReply.skipStoryOff"));
  }
  return issues;
}

/** The port issue validate.ts uses for every "next" link. */
function nextIssues(node: NodeInput, knownKeys: ReadonlySet<string>, field: string, required: boolean): IgIssue[] {
  const key = node.config[field];
  if (!key) return required ? [{ severity: "error", scope: "node", node_key: node.node_key, field, message: tFlows("nodeNeedsNext") }] : [];
  if (typeof key !== "string" || !knownKeys.has(key))
    return [{ severity: "error", scope: "node", node_key: node.node_key, field, message: tFlows("nodeMissingNext", { key: String(key) }) }];
  return [];
}

/** The cards of a send_card / send_gallery node (raw config). */
export function configCards(node: NodeInput): Array<Record<string, unknown>> {
  if (node.node_type === "send_card") return node.config.card && typeof node.config.card === "object" ? [node.config.card as Record<string, unknown>] : [];
  return Array.isArray(node.config.cards) ? (node.config.cards as unknown[]).map((c) => (c && typeof c === "object" ? c as Record<string, unknown> : {})) : [];
}

/** Routed postback buttons of a card node (their next_node_key), in order. */
export function cardRouteTargets(node: NodeInput): string[] {
  return configCards(node).flatMap((card) => (Array.isArray(card.buttons) ? card.buttons as Array<Record<string, unknown>> : []))
    .filter((b) => b && b.type === "postback" && typeof b.next_node_key === "string" && b.next_node_key)
    .map((b) => b.next_node_key as string);
}

/** Whether a card node has "go to a step" (postback) buttons: it then waits for a tap (one with no next step ends the run). */
export function cardHasPostbacks(node: NodeInput): boolean {
  return configCards(node).some((card) => Array.isArray(card.buttons)
    && (card.buttons as Array<Record<string, unknown>>).some((b) => b && b.type === "postback"));
}

/** A private reply with an opening button waits for the tap. */
export const privateReplyWaits = (config: Record<string, unknown>): boolean =>
  typeof config.opt_in_label === "string" && config.opt_in_label.trim() !== "";

function cardIssues(node: NodeInput, knownKeys: ReadonlySet<string>): IgIssue[] {
  const issues: IgIssue[] = [];
  const at = (field: string, message: string) => issues.push({ severity: "error", scope: "node", node_key: node.node_key, field, message });
  const cards = configCards(node);
  const base = node.node_type === "send_card" ? "card" : "cards";
  if (node.node_type === "send_gallery") {
    if (!Array.isArray(node.config.cards) || cards.length === 0) at("cards", tNodes("gallery.needsCard"));
    else if (cards.length > INSTAGRAM_LIMITS.genericCards) at("cards", tNodes("gallery.maxCards", { max: INSTAGRAM_LIMITS.genericCards }));
  } else if (!cards.length) at("card", tNodes("card.titleRequired"));
  const replyIds = new Set<string>();
  cards.forEach((card, i) => {
    const prefix = node.node_type === "send_card" ? "card" : `${base}.${i}`;
    const title = card.title;
    if (typeof title !== "string" || !title.trim()) at(`${prefix}.title`, tNodes("card.titleRequired"));
    else if (charLength(title) > INSTAGRAM_LIMITS.cardTitleChars) at(`${prefix}.title`, tNodes("card.titleTooLong", { max: INSTAGRAM_LIMITS.cardTitleChars }));
    if (card.subtitle !== undefined && card.subtitle !== "" &&
      (typeof card.subtitle !== "string" || charLength(card.subtitle) > INSTAGRAM_LIMITS.cardSubtitleChars))
      at(`${prefix}.subtitle`, tNodes("card.subtitleTooLong", { max: INSTAGRAM_LIMITS.cardSubtitleChars }));
    for (const field of ["image_url", "default_url"] as const) {
      if (card[field] !== undefined && card[field] !== "" && !validHttpsUrl(card[field])) at(`${prefix}.${field}`, tNodes("card.badUrl"));
    }
    const buttons = card.buttons;
    if (buttons === undefined) return;
    if (!Array.isArray(buttons) || buttons.length > INSTAGRAM_LIMITS.buttons) {
      at(`${prefix}.buttons`, tNodes("card.maxButtons", { max: INSTAGRAM_LIMITS.buttons }));
      return;
    }
    buttons.forEach((raw, j) => {
      const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const field = `${prefix}.buttons.${j}`;
      const titled = typeof b.title === "string" && b.title.trim() !== "" && charLength(b.title) <= INSTAGRAM_LIMITS.buttonTitleChars;
      if (b.type === "web_url") {
        if (!titled || !validHttpsUrl(b.url)) at(field, tNodes("card.buttonInvalid", { max: INSTAGRAM_LIMITS.buttonTitleChars }));
      } else if (b.type === "buy") {
        // Stage 5: a checkout link for this amount (lib/flows/buy-button.ts); the payments capability is checked on publish.
        if (!titled || typeof b.amount_minor !== "number" || !Number.isInteger(b.amount_minor) || b.amount_minor <= 0
          || b.amount_minor > 100_000_000 || typeof b.currency !== "string" || !/^[A-Z]{3}$/.test(b.currency))
          at(field, tNodes("card.buttonInvalid", { max: INSTAGRAM_LIMITS.buttonTitleChars }));
      } else if (b.type === "postback") {
        const id = typeof b.reply_id === "string" ? b.reply_id : "";
        if (!titled || !id.trim() || id.length > INSTAGRAM_LIMITS.postbackPayloadChars) at(field, tNodes("card.buttonInvalid", { max: INSTAGRAM_LIMITS.buttonTitleChars }));
        else if (replyIds.has(id)) at(`${field}.reply_id`, tFlows("duplicateButtonReplyId", { id }));
        replyIds.add(id);
        const next = b.next_node_key;
        if (!next) at(`${field}.next_node_key`, tFlows("buttonNeedsNext", { n: j + 1 }));
        else if (typeof next !== "string" || !knownKeys.has(next)) at(`${field}.next_node_key`, tFlows("buttonMissingNext", { n: j + 1, key: String(next) }));
      } else {
        at(field, tNodes("card.buttonInvalid", { max: INSTAGRAM_LIMITS.buttonTitleChars }));
      }
    });
  });
  const routed = cardHasPostbacks(node);
  if (routed && node.config.next_node_key) at("next_node_key", tNodes("card.routesAndNext"));
  if (!routed) issues.push(...nextIssues(node, knownKeys, "next_node_key", false));
  return issues;
}

/**
 * Config checks for the Instagram-only steps and Instagram link buttons. v3.3-a: `flow` gives the comment triggers whose
 * accounts' fewest wordings a "Reply to comment" step must meet.
 */
export function igNodeIssues(node: NodeInput, knownKeys: ReadonlySet<string>, comments: CommentPublishContext = {},
  flow?: { trigger_type: FlowTriggerType; trigger_config?: unknown; extra_triggers?: unknown }): IgIssue[] {
  const cfg = node.config;
  const issues: IgIssue[] = [];
  const at = (field: string, message: string, severity: "error" | "warning" = "error") =>
    issues.push({ severity, scope: "node", node_key: node.node_key, field, message });
  switch (node.node_type) {
    case "ig_comment_reply": {
      const replies = cfg.replies;
      if (!Array.isArray(replies) || replies.length === 0) at("replies", tNodes("igCommentReply.needsReply"));
      else if (replies.length > maxWordings(comments)) at("replies", tNodes("igCommentReply.maxReplies", { max: maxWordings(comments) }));
      else if (replies.some((r) => !validCommentReply(r))) at("replies", tNodes("igCommentReply.tooLong", { max: INSTAGRAM_LIMITS.commentReplyChars }));
      else {
        const triggers = flow ? effectiveTriggers({ ...flow, trigger_config: flow.trigger_config ?? {} }).filter((t) => t.trigger_type === "ig_comment") : [];
        const problem = publicReplyProblem(replies, comments, triggers.map((t) => t.config as unknown as Record<string, unknown>));
        if (problem) at("replies", problem);
      }
      issues.push(...nextIssues(node, knownKeys, "next_node_key", false));
      break;
    }
    case "ig_private_reply": {
      if (typeof cfg.text !== "string" || !cfg.text.trim()) at("text", tNodes("igPrivateReply.textRequired"));
      else if (utf8Bytes(cfg.text) > INSTAGRAM_LIMITS.textBytes) at("text", tNodes("igPrivateReply.textTooLong", { max: INSTAGRAM_LIMITS.textBytes }));
      issues.push(...wordingIssues(node.node_key, cfg, { bytes: INSTAGRAM_LIMITS.textBytes }));
      const label = cfg.opt_in_label;
      if (label !== undefined && label !== "" && (typeof label !== "string" || charLength(label.trim()) > INSTAGRAM_LIMITS.quickReplyTitleChars))
        at("opt_in_label", tNodes("igPrivateReply.optInTooLong", { max: INSTAGRAM_LIMITS.quickReplyTitleChars }));
      // Backlog 254. A card's button is the opening button, so its own buttons are not read. Its picture is a file uploaded here, as on
      // Messenger and website chat (the send checks that it is this workspace's own).
      if (cfg.opener !== undefined && cfg.opener !== "text" && cfg.opener !== "card") at("opener", tNodes("igPrivateReply.sellingOff"));
      if (cfg.opener === "card") {
        const picture = (cfg.card as { image_url?: unknown } | null | undefined)?.image_url;
        issues.push(...cardIssues({ ...node, node_type: "send_card", config: { card: { ...(cfg.card as object | undefined), image_url: undefined, buttons: undefined } } }, knownKeys));
        if (picture !== undefined && picture !== "" && (typeof picture !== "string" || !picture.startsWith("/api/media/object?"))) at("card.image_url", tNodes("igPrivateReply.cardPicture"));
        if (!privateReplyWaits(cfg)) at("opt_in_label", tNodes("igPrivateReply.cardNeedsButton"));
      }
      if (cfg.skip_when_open !== undefined && typeof cfg.skip_when_open !== "boolean") at("skip_when_open", tNodes("igPrivateReply.sellingOff"));
      // No typing delay before the private reply (Meta: one message, sent as the reply to the comment).
      if (cfg.delay_seconds !== undefined && cfg.delay_seconds !== null) at("delay_seconds", tNodes("igPrivateReply.noInput"));
      issues.push(...nextIssues(node, knownKeys, "next_node_key", privateReplyWaits(cfg)));
      break;
    }
    case "send_card":
    case "send_gallery":
      issues.push(...cardIssues(node, knownKeys));
      break;
    case "send_buttons": {
      const links = cfg.link_buttons;
      if (links === undefined) break;
      const reply = Array.isArray(cfg.buttons) ? cfg.buttons.length : 0;
      if (!Array.isArray(links) || (links.length > 0 && reply + links.length > INSTAGRAM_LIMITS.buttons)) {
        at("link_buttons", tNodes("buttons.maxButtons", { max: INSTAGRAM_LIMITS.buttons }));
        break;
      }
      links.forEach((raw, i) => {
        const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        if (typeof b.title !== "string" || !b.title.trim() || charLength(b.title) > INSTAGRAM_LIMITS.buttonTitleChars || !validHttpsUrl(b.url))
          at(`link_buttons.${i}`, tNodes("buttons.badLink", { max: INSTAGRAM_LIMITS.buttonTitleChars }));
      });
      const text = [cfg.header_text, cfg.text, cfg.footer_text].filter((p): p is string => typeof p === "string" && p.trim() !== "").join("\n\n");
      if (links.length && charLength(text) > INSTAGRAM_LIMITS.buttonTemplateTextChars)
        at("text", tNodes("buttons.textTooLong", { max: INSTAGRAM_LIMITS.buttonTemplateTextChars }));
      break;
    }
  }
  return issues;
}

/** v3.3-b: "Remember for 30 days" and "Send anyway after N tries" belong to a step whose one rule is "follows you". */
function followGateIssues(node: NodeInput, comments: CommentPublishContext): IgIssue[] {
  const issues: IgIssue[] = [];
  const { follow_remember: remember, follow_max_tries: tries } = node.config;
  const at = (field: string, message: string, severity: IgIssue["severity"] = "error") => issues.push({ severity, scope: "node", node_key: node.node_key, field, message });
  const check = (field: string, value: unknown, valid: boolean, message: string) => {
    if (value === undefined || value === false) return;
    if (!isFollowGate(node.config)) at(field, tNodes("igProfile.followOptionsOnly"));
    else if (!valid) at(field, message);
    else if (comments.followGateV2 === false) at(field, tNodes("igProfile.followOptionsOff"), "warning");
  };
  check("follow_remember", remember, remember === true, tNodes("igProfile.badFollowRemember"));
  check("follow_max_tries", tries, followMaxTries(node.config) !== null, tNodes("igProfile.badFollowTries", { max: FOLLOW_TRIES_MAX }));
  return issues;
}

/** The next nodes of a node for the comment-flow walk (every branch, plus a timeout port). */
type Successors = (node: NodeInput) => string[];

/**
 * Flow-level Instagram rules: link buttons and profile conditions only where
 * the flow runs on Instagram alone; the comment-reply step only in comment
 * flows; and the comment-flow private-reply shape described at the top.
 */
export function igFlowIssues(
  flow: { trigger_type: FlowTriggerType; trigger_config?: unknown; extra_triggers?: unknown; entry_node_id: string | null; channel_scope?: FlowChannelScope | null },
  nodes: readonly NodeInput[],
  successors: Successors,
  comments: CommentPublishContext = {},
): IgIssue[] {
  const issues: IgIssue[] = [];
  // v3.3-b: only an Instagram chat has story replies.
  if (flow.trigger_type === "default_reply" && (flow.trigger_config as { skip_story_replies?: unknown } | null | undefined)?.skip_story_replies === true
    && !scopeIncludes(flow.channel_scope, "instagram"))
    issues.push({ severity: "error", scope: "trigger", field: "trigger_config.skip_story_replies", message: tTriggers("defaultReply.skipStoryOnlyInstagram") });
  const onWhatsApp = scopeIncludes(flow.channel_scope, "whatsapp");
  // Stage 5: a flow may also start from extra triggers. Any comment trigger makes it a comment flow
  // (its comment runs still open with the private reply); a run that starts from a message instead
  // sends the private reply as an ordinary message and skips the public comment reply (engine.ts).
  const types = effectiveTriggerTypes({ trigger_type: flow.trigger_type, trigger_config: flow.trigger_config ?? {}, extra_triggers: flow.extra_triggers });
  const comment = types.some((type) => startsFromComment(type));
  const postComment = types.includes("ig_comment");
  for (const node of nodes) {
    const at = (field: string, message: string) => issues.push({ severity: "error", scope: "node", node_key: node.node_key, field, message });
    if (onWhatsApp && node.node_type === "send_buttons" && Array.isArray(node.config.link_buttons) && node.config.link_buttons.length)
      at("link_buttons", tNodes("buttons.linkOnlyInstagram"));
    if (node.node_type === "condition") {
      const rules = Array.isArray(node.config.rules) ? node.config.rules as Array<Record<string, unknown>> : [node.config];
      rules.forEach((rule, i) => {
        if (rule?.subject !== "ig_profile") return;
        const field = Array.isArray(node.config.rules) ? `rules.${i}.subject` : "subject";
        if (onWhatsApp || flow.channel_scope === "messenger") at(field, tNodes("igProfile.onlyInstagram"));
        if (!(IG_PROFILE_FACTS as readonly unknown[]).includes(rule.subject_key)) at(field.replace(/subject$/, "subject_key"), tNodes("igProfile.badFact"));
      });
      issues.push(...followGateIssues(node, comments));
    }
    // A Live comment gets no public reply (Stage 3): that step stays in post-comment flows.
    if (node.node_type === "ig_comment_reply" && !postComment) at("node_type", tNodes("igCommentReply.onlyCommentFlows"));
    else if (!comment && node.node_type === "ig_private_reply") at("node_type", tNodes("igPrivateReply.firstOnly"));
  }
  if (!comment || !flow.entry_node_id) return issues;

  const byKey = new Map(nodes.map((n) => [n.node_key, n]));
  // Walk every path from the entry through the steps allowed before the private reply.
  const first = new Set<string>();
  const seen = new Set<string>();
  const pending = [flow.entry_node_id];
  let flowIssue = false;
  while (pending.length) {
    const key = pending.pop()!;
    if (seen.has(key)) continue;
    seen.add(key);
    const node = byKey.get(key);
    if (!node) continue;
    if (node.node_type === "ig_private_reply") {
      first.add(key);
      continue;
    }
    if (!BEFORE_PRIVATE_REPLY.has(node.node_type)) {
      // A path that messages the customer, waits or ends before the private reply.
      issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: "node_type", message: tNodes("igPrivateReply.firstOnly") });
      flowIssue = true;
      continue;
    }
    pending.push(...successors(node));
  }
  if (!first.size && !flowIssue) issues.push({ severity: "error", scope: "flow", message: tNodes("igPrivateReply.firstOnly") });

  for (const node of nodes) {
    if (node.node_type !== "ig_private_reply") continue;
    if (!first.has(node.node_key)) {
      issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: "node_type", message: tNodes("igPrivateReply.onlyOne") });
      continue;
    }
    // After the private reply: no direct message unless the opening button waits first.
    const waits = privateReplyWaits(node.config);
    const after = new Set<string>();
    const queue = successors(node);
    while (queue.length) {
      const key = queue.pop()!;
      if (after.has(key)) continue;
      after.add(key);
      const next = byKey.get(key);
      if (!next) continue;
      // A second private reply is reported above (it is not a first one).
      if (next.node_type === "ig_private_reply") continue;
      if (!waits && needsMessagingWindow(next.node_type)) {
        issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: "opt_in_label", message: tNodes("igPrivateReply.noDmWithoutOptIn") });
        break;
      }
      queue.push(...successors(next));
    }
  }
  return issues;
}
