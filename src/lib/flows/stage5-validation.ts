// Publish checks for the Stage 5 steps and settings (validate.ts calls
// these). Pure and client-safe, like validate.ts, so the builder shows the
// same issues the server refuses on publish. The engine (engine.ts,
// nodes/*.ts) reads the same configs and skips anything malformed at run
// time; these checks keep such a flow from going live in the first place.
import { getT } from "@/lib/i18n/translate";
import { isValidTimeZone } from "@/lib/automations/time-of-day";
import { scopeIncludes } from "@/lib/channels/capabilities";
import { randomizerPaths } from "./nodes/randomizer";
import { INSTAGRAM_LONG_WAIT_MS, dateInstant, durationMs, isSmartDelayUnit, maxWaitMs, sendWindowOf, SMART_DELAY_MAX_OFFSET_MINUTES } from "./nodes/smart-delay";
import {
  AI_GOAL_LIMITS,
  AI_GOAL_TYPES,
  AI_LEAD_FIELDS,
  FLOW_ACTION_TYPES,
  FLOW_STEP_LIMITS,
  PAUSE_MINUTES_CHOICES,
  SYSTEM_FACTS,
  type FlowActionType,
  type FlowChannelScope,
  makesDiscountCodes,
} from "./types";
import { flowTicketProblem, MAX_TICKET_SUBJECT } from "@/lib/customer-tickets/types";
import { ONE_TIME_CODE_LIMITS, readOneTimeCode } from "@/lib/flows/one-time-code-config";

const tFlows = getT("Validation.flows");
const tActions = getT("Flows.nodes.actions");
const tRandomizer = getT("Flows.nodes.randomizer");
const tDelay = getT("Flows.nodes.smartDelay");
const tSheets = getT("Flows.nodes.googleSheets");
const tGoals = getT("Flows.aiGoals");
const tSaveTo = getT("Flows.saveTo");
const tMessenger = getT("Flows.messenger");

/**
 * v2.3-g: actions a Messenger flow may not have. Consent is WhatsApp's or Instagram's own and must never change from a Messenger chat,
 * conversions are logged for those two channels only (analytics/conversion-log.ts), there are no sequences on Messenger, and a discount
 * code is for the shop, which no Messenger step opens.
 */
export const MESSENGER_REFUSED_ACTIONS: ReadonlySet<FlowActionType> = new Set(["set_channel_consent", "log_conversion", "subscribe_sequence", "unsubscribe_sequence",
  "create_discount_code"]);

export interface Stage5Issue {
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** workspace_attributes.key (lib/workspace/attributes.ts ATTRIBUTE_KEY, which is server-only). */
export const WORKSPACE_FIELD_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const VAR_KEY = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const NODE_KEY = /^[A-Za-z0-9_-]{1,100}$/;
const SET_VALUE_MAX = 1000;
/** Contact fields a flow may write (set_field, "save answer to"). Phone only fills a contact without one. */
export const FLOW_WRITABLE_CONTACT_FIELDS = ["name", "email", "phone", "company"] as const;

export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Where a set_field action or "save answer to" writes: a contact field or a custom field of this workspace. */
export function validSaveTarget(target: unknown, key: unknown): boolean {
  if (target === "contact_field") return (FLOW_WRITABLE_CONTACT_FIELDS as readonly unknown[]).includes(key);
  if (target === "custom_field") return isUuid(key);
  return false;
}

/** Whether a flow may use the WhatsApp "Record consent" action: a WhatsApp-only flow, with CONSENT_STATUS_V2_ENABLED on (v1.1-i). */
export interface ConsentStepContext {
  channelScope?: FlowChannelScope | null;
  consentV2?: boolean;
  /** Backlog 341: ONE_TIME_CODES_ENABLED. */
  oneTimeCodes?: boolean;
  /** Backlog 179: FLOW_TICKET_STEP_ENABLED with customer tickets on. */
  ticketStep?: boolean;
}

/** The rule an action breaks, as a message, or null when it is well formed. `flowId`: this flow (never started or stopped by itself). */
export function actionProblem(raw: unknown, flowId?: string, consent: ConsentStepContext = {}): string | null {
  if (!raw || typeof raw !== "object") return tActions("invalid");
  const a = raw as Record<string, unknown>;
  if (!(FLOW_ACTION_TYPES as readonly unknown[]).includes(a.type)) return tActions("invalid");
  if (consent.channelScope === "messenger" && MESSENGER_REFUSED_ACTIONS.has(a.type as FlowActionType))
    return tMessenger("issueAction", { action: tActions(a.type === "set_channel_consent" && a.channel === "whatsapp" ? "recordConsent" : `types.${a.type as FlowActionType}`) });
  switch (a.type) {
    case "add_tag":
    case "remove_tag":
      return isUuid(a.tag_id) ? null : tFlows("setTagNeedsTag");
    case "set_field":
      if (!validSaveTarget(a.target, a.key)) return tFlows("setAttributeBadKey");
      return typeof a.value === "string" && a.value.length <= SET_VALUE_MAX ? null : tFlows("setAttributeValueTooLong", { max: SET_VALUE_MAX });
    case "set_workspace_field": {
      if (typeof a.key !== "string" || !WORKSPACE_FIELD_KEY.test(a.key)) return tFlows("setAttributeBadKey");
      if (typeof a.value !== "string" || a.value.length > SET_VALUE_MAX) return tFlows("setAttributeValueTooLong", { max: SET_VALUE_MAX });
      if (a.mode === "set") return a.value.trim() ? null : tActions("invalid");
      // An increment adds a plain decimal number (a placeholder is not allowed: it would be customer input).
      return a.mode === "increment" && /^-?\d{1,12}(\.\d{1,6})?$/.test(a.value.trim()) ? null : tActions("invalid");
    }
    case "set_channel_consent":
      if (a.channel === "whatsapp" && (a.state === "opted_in" || a.state === "opted_out"))
        return consent.consentV2 === true && (consent.channelScope ?? "whatsapp") === "whatsapp" ? null : tFlows("consentStepUnavailable");
      return a.channel === "instagram" && (a.state === "opted_in" || a.state === "opted_out") ? null : tActions("invalid");
    case "subscribe_sequence":
    case "unsubscribe_sequence":
      return isUuid(a.sequence_id) ? null : tActions("invalid");
    case "start_flow":
    case "stop_flow":
      if (!isUuid(a.flow_id)) return tFlows("connectNeedsFlow");
      return flowId && a.flow_id.toLowerCase() === flowId.toLowerCase() ? tActions("selfFlow") : null;
    case "pause_automations":
      return (PAUSE_MINUTES_CHOICES as readonly unknown[]).includes(a.minutes) ? null : tActions("invalid");
    case "resume_automations":
      return null;
    case "log_conversion":
      return isUuid(a.event_type_id) ? null : tFlows("conversionInvalidEvent");
    case "set_conversation_status":
      return a.status === "open" || a.status === "closed" ? null : tActions("invalid");
    case "create_deal":
      if (!isUuid(a.pipeline_id) || !isUuid(a.stage_id)) return tActions("dealNeedsStage");
      if (typeof a.title !== "string" || !a.title.trim() || a.title.length > 200) return tActions("dealNeedsTitle");
      return a.value === undefined || (typeof a.value === "number" && Number.isFinite(a.value) && a.value >= 0) ? null : tActions("invalid");
    case "move_deal_stage":
      if (!isUuid(a.pipeline_id) || !isUuid(a.stage_id)) return tActions("dealNeedsStage");
      return a.status === undefined || a.status === "won" || a.status === "lost" ? null : tActions("invalid");
    case "add_to_email_list":
      // v2.4-g: the audience is the workspace's Mailchimp connection; the step names the one button that counts as email consent.
      if (Object.keys(a).some((k) => k !== "type" && k !== "consent_reply_id")) return tActions("invalid");
      return typeof a.consent_reply_id === "string" && a.consent_reply_id.trim() && a.consent_reply_id.length <= 256
        ? null : tActions("emailListNeedsButton");
    case "create_discount_code":
      if (consent.oneTimeCodes !== true) return tActions("discountCodeOff");
      if (Object.keys(a).some((k) => !["type", "percent", "hours", "var_key"].includes(k))) return tActions("invalid");
      if (!readOneTimeCode(a)) return tActions("discountCodeLimits", ONE_TIME_CODE_LIMITS);
      // A name starting with "_" is the engine's own.
      return typeof a.var_key === "string" && a.var_key.length <= 100 && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(a.var_key) ? null : tActions("discountCodeNeedsName");
    case "create_ticket": {
      if (consent.ticketStep !== true) return tActions("ticketOff");
      if (Object.keys(a).some((k) => !["type", "subject", "priority", "team_id"].includes(k))) return tActions("invalid");
      const problem = flowTicketProblem(a);
      return problem === "subject" ? tActions("ticketNeedsSubject", { max: MAX_TICKET_SUBJECT }) : problem && tActions("invalid");
    }
    case "notify_team":
      if (a.target !== "assignee" && a.target !== "admins") return tActions("invalid");
      return a.note === undefined || (typeof a.note === "string" && a.note.length <= FLOW_STEP_LIMITS.notifyNoteChars) ? null : tActions("invalid");
    default:
      return tActions("invalid");
  }
}

/** The keys of the send_buttons and send_list steps that have a button or list row with this reply id. */
export function stepsWithReplyId(nodes: Iterable<{ node_key: string; node_type: string; config: unknown }>, replyId: string): string[] {
  const keys: string[] = [];
  for (const node of nodes) {
    const cfg = (node.config ?? {}) as { buttons?: unknown; sections?: unknown };
    const items = node.node_type === "send_buttons" && Array.isArray(cfg.buttons) ? cfg.buttons
      : node.node_type === "send_list" && Array.isArray(cfg.sections)
        ? (cfg.sections as Array<{ rows?: unknown }>).flatMap((s) => (Array.isArray(s?.rows) ? s.rows : []))
        : [];
    if ((items as Array<{ reply_id?: unknown }>).some((item) => item?.reply_id === replyId)) keys.push(node.node_key);
  }
  return keys;
}

/** The titles of the buttons and list rows with this reply id (a list goes out on Instagram as quick replies with the row titles). */
export function titlesOfReplyId(nodes: Iterable<{ node_type: string; config: unknown }>, replyId: string): string[] {
  const titles: string[] = [];
  for (const node of nodes) {
    const cfg = (node.config ?? {}) as { buttons?: unknown; sections?: unknown };
    const items = node.node_type === "send_buttons" && Array.isArray(cfg.buttons) ? cfg.buttons
      : node.node_type === "send_list" && Array.isArray(cfg.sections)
        ? (cfg.sections as Array<{ rows?: unknown }>).flatMap((s) => (Array.isArray(s?.rows) ? s.rows : []))
        : [];
    for (const item of items as Array<{ reply_id?: unknown; title?: unknown }>)
      if (item?.reply_id === replyId) titles.push(typeof item.title === "string" ? item.title : "");
  }
  return titles;
}

/**
 * v2.4-g: an "Add to Mailchimp list" consent button must be on exactly one step. Reply ids are only unique within a step
 * (btn_1, btn_2...), so a "Yes" with the same id on another question would otherwise count as email consent.
 * left-c: in an Instagram flow its title must be plain text, because the tap is proved there by comparing titles.
 */
export function emailConsentIssues(nodes: readonly NodeInput[], instagram = false): Stage5Issue[] {
  const issues: Stage5Issue[] = [];
  for (const node of nodes) {
    for (const field of ["actions", "on_success_actions"] as const) {
      const list = node.config?.[field];
      if (!Array.isArray(list)) continue;
      list.slice(0, FLOW_STEP_LIMITS.actionsMax).forEach((raw, i) => {
        const a = (raw ?? {}) as { type?: unknown; consent_reply_id?: unknown };
        // A missing or malformed id is already reported by actionProblem.
        if (a.type !== "add_to_email_list" || typeof a.consent_reply_id !== "string" || !a.consent_reply_id.trim()) return;
        const steps = stepsWithReplyId(nodes, a.consent_reply_id).length;
        if (steps !== 1) issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: `${field}.${i}`,
          message: tActions(steps === 0 ? "emailListNeedsButton" : "emailListButtonNotUnique") });
        else if (instagram && titlesOfReplyId(nodes, a.consent_reply_id).some((title) => !title.trim() || title.includes("{{")))
          issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: `${field}.${i}`, message: tActions("emailListButtonPlainTitle") });
      });
    }
  }
  return issues;
}

/** The steps a customer's tap on this step's buttons or list options leads to. */
function tapTargets({ node_type, config }: NodeInput): unknown[] {
  const cfg = config as { buttons?: unknown; sections?: unknown };
  const items = node_type === "send_buttons" || node_type === "send_template" ? cfg.buttons
    : node_type === "send_list" && Array.isArray(cfg.sections)
      ? (cfg.sections as Array<{ rows?: unknown }>).flatMap((s) => (Array.isArray(s?.rows) ? s.rows : []))
      : [];
  return Array.isArray(items) ? (items as Array<{ next_node_key?: unknown }>).map((item) => item?.next_node_key) : [];
}

/**
 * Record consent (WhatsApp opt-in) is saved only when the customer's newest message is a tap (nodes/actions.ts recordWhatsAppConsent);
 * otherwise the run ends. Warns when the step can be reached any other way than straight from a button or list option. A question's
 * actions on a valid answer follow a typed message, so there it always warns. A warning never blocks publishing.
 */
export function consentStepIssues(nodes: readonly NodeInput[], outgoingEdges: (node: NodeInput) => string[]): Stage5Issue[] {
  const issues: Stage5Issue[] = [];
  const onlyByTap = (key: string) => {
    let taps = 0, all = 0;
    for (const from of nodes) {
      taps += tapTargets(from).filter((target) => target === key).length;
      all += outgoingEdges(from).filter((target) => target === key).length;
    }
    return taps > 0 && all <= taps;
  };
  for (const node of nodes) {
    for (const field of ["actions", "on_success_actions"] as const) {
      const list = node.config?.[field];
      if (!Array.isArray(list)) continue;
      list.slice(0, FLOW_STEP_LIMITS.actionsMax).forEach((raw, i) => {
        const a = (raw ?? {}) as { type?: unknown; channel?: unknown; state?: unknown };
        if (a.type !== "set_channel_consent" || a.channel !== "whatsapp" || a.state !== "opted_in") return;
        if (field === "actions" && onlyByTap(node.node_key)) return;
        issues.push({ severity: "warning", scope: "node", node_key: node.node_key, field: `${field}.${i}`, message: tActions("consentNeedsButton") });
      });
    }
  }
  return issues;
}

/** A list of actions (the Actions step, or a question's actions on a valid answer). */
export function actionListIssues(nodeKey: string, field: string, raw: unknown, required: boolean, flowId?: string, consent: ConsentStepContext = {}): Stage5Issue[] {
  const issues: Stage5Issue[] = [];
  const at = (f: string, message: string) => issues.push({ severity: "error", scope: "node", node_key: nodeKey, field: f, message });
  if (raw === undefined || raw === null) {
    if (required) at(field, tActions("empty"));
    return issues;
  }
  if (!Array.isArray(raw)) {
    at(field, tActions("invalid"));
    return issues;
  }
  if (raw.length < FLOW_STEP_LIMITS.actionsMin) {
    if (required) at(field, tActions("empty"));
    return issues;
  }
  if (raw.length > FLOW_STEP_LIMITS.actionsMax) at(field, tActions("limit", { max: FLOW_STEP_LIMITS.actionsMax }));
  raw.slice(0, FLOW_STEP_LIMITS.actionsMax).forEach((action, i) => {
    const problem = actionProblem(action, flowId, consent);
    if (problem) at(`${field}.${i}`, problem);
  });
  return issues;
}

function nextIssue(node: NodeInput, knownKeys: ReadonlySet<string>, field: string, required: boolean): Stage5Issue[] {
  const key = node.config[field];
  if (!key) return required ? [{ severity: "error", scope: "node", node_key: node.node_key, field, message: tFlows("nodeNeedsNext") }] : [];
  if (typeof key !== "string" || !knownKeys.has(key))
    return [{ severity: "error", scope: "node", node_key: node.node_key, field, message: tFlows("nodeMissingNext", { key: String(key) }) }];
  return [];
}

export interface Stage5NodeContext {
  flowId?: string;
  channelScope?: FlowChannelScope | null;
  consentV2?: boolean;
  oneTimeCodes?: boolean;
  ticketStep?: boolean;
  /** False (FLOW_STEP_OPTIONS_ENABLED off) keeps a random split to 6 paths. */
  stepOptions?: boolean;
}

/** Checks for one Stage 5 step, or for the Stage 5 settings on an older step. */
export function stage5NodeIssues(node: NodeInput, knownKeys: ReadonlySet<string>, ctx: Stage5NodeContext = {}): Stage5Issue[] {
  const cfg = node.config ?? {};
  const issues: Stage5Issue[] = [];
  const at = (field: string, message: string, severity: "error" | "warning" = "error") =>
    issues.push({ severity, scope: "node", node_key: node.node_key, field, message });
  switch (node.node_type) {
    case "actions":
      issues.push(...actionListIssues(node.node_key, "actions", cfg.actions, true, ctx.flowId, ctx));
      // The last step of a flow may be an Actions step: the run ends after it.
      issues.push(...nextIssue(node, knownKeys, "next_node_key", false));
      break;

    case "randomizer": {
      const raw = Array.isArray(cfg.paths) ? cfg.paths : [];
      const paths = randomizerPaths(cfg);
      const max = ctx.stepOptions === false ? FLOW_STEP_LIMITS.randomizerPathsMaxOff : FLOW_STEP_LIMITS.randomizerPathsMax;
      if (paths.length !== raw.length) at("paths", tRandomizer("limit", { max }));
      if (paths.length < FLOW_STEP_LIMITS.randomizerPathsMin || paths.length > max) at("paths", tRandomizer("limit", { max }));
      else if (paths.reduce((sum, p) => sum + p.weight, 0) !== 100) at("paths", tRandomizer("totalInvalid"));
      if (cfg.sticky !== undefined && typeof cfg.sticky !== "boolean") at("sticky", tRandomizer("limit", { max }));
      paths.forEach((p, i) => {
        if (!p.next_node_key) at(`paths.${i}.next_node_key`, tFlows("nodeNeedsNext"));
        else if (!knownKeys.has(p.next_node_key)) at(`paths.${i}.next_node_key`, tFlows("nodeMissingNext", { key: p.next_node_key }));
      });
      break;
    }

    case "smart_delay":
      issues.push(...smartDelayIssues(node, ctx.channelScope));
      issues.push(...nextIssue(node, knownKeys, "next_node_key", true));
      break;

    case "google_sheets": {
      const op = cfg.op;
      if (op !== "insert_row" && op !== "get_row" && op !== "update_row") at("op", tSheets("invalid"));
      if (!str(cfg.spreadsheet_id).trim() || str(cfg.spreadsheet_id).length > 200 || !/^[A-Za-z0-9_-]+$/.test(str(cfg.spreadsheet_id))) at("spreadsheet_id", tSheets("invalid"));
      if (!str(cfg.sheet).trim() || str(cfg.sheet).length > 100) at("sheet", tSheets("invalid"));
      const pair = (v: unknown) => Boolean(v) && typeof v === "object" && str((v as Record<string, unknown>).column).trim() !== ""
        && str((v as Record<string, unknown>).column).length <= 100 && typeof (v as Record<string, unknown>).value === "string"
        && ((v as Record<string, unknown>).value as string).length <= SET_VALUE_MAX;
      const columns = cfg.columns;
      if (!Array.isArray(columns) || columns.length > FLOW_STEP_LIMITS.sheetColumns || !columns.every(pair)) at("columns", tSheets("invalid"));
      else if (op !== "get_row" && columns.length === 0) at("columns", tSheets("invalid"));
      if ((op === "get_row" || op === "update_row") && !pair(cfg.match)) at("match", tSheets("invalid"));
      const map = cfg.var_map;
      if (map !== undefined && (!Array.isArray(map) || map.length > FLOW_STEP_LIMITS.sheetColumns
        || !map.every((m) => m && typeof m === "object" && str((m as Record<string, unknown>).column).trim()
          && VAR_KEY.test(str((m as Record<string, unknown>).var_key))))) at("var_map", tSheets("invalid"));
      issues.push(...nextIssue(node, knownKeys, "next_node_key", true));
      issues.push(...nextIssue(node, knownKeys, "failure_next", false));
      break;
    }

    case "collect_input": {
      const saveTo = cfg.save_to;
      if (saveTo !== undefined && saveTo !== null) {
        const s = saveTo as Record<string, unknown>;
        if (typeof saveTo !== "object" || !validSaveTarget(s.target, s.key)) at("save_to", tSaveTo("label"));
      }
      issues.push(...actionListIssues(node.node_key, "on_success_actions", cfg.on_success_actions, false, ctx.flowId, ctx));
      break;
    }

    case "ai_reply":
      issues.push(...aiGoalIssues(node, knownKeys));
      issues.push(...growFollowersIssues(node, ctx.channelScope));
      break;
  }
  if (cfg.save_to !== undefined && cfg.save_to !== null && node.node_type !== "collect_input" && node.node_type !== "ai_reply") at("save_to", tSaveTo("label"));
  return issues;
}

/** The delay itself: mode, amount or date, send hours, time zone, and the 24-hour window warnings. */
function smartDelayIssues(node: NodeInput, scope?: FlowChannelScope | null): Stage5Issue[] {
  const cfg = node.config;
  const issues: Stage5Issue[] = [];
  const at = (field: string, message: string, severity: "error" | "warning" = "error") =>
    issues.push({ severity, scope: "node", node_key: node.node_key, field, message });
  if (cfg.mode === "duration") {
    if (cfg.amount_field_id !== undefined && cfg.amount_field_id !== "") {
      if (!isUuid(cfg.amount_field_id)) at("amount_field_id", tDelay("invalid"));
      if (!isSmartDelayUnit(cfg.unit)) at("unit", tDelay("invalid"));
    } else {
      const ms = durationMs(cfg.amount, cfg.unit);
      if (typeof cfg.amount !== "number" || !isSmartDelayUnit(cfg.unit) || cfg.amount <= 0) at("amount", tDelay("invalid"));
      else if (ms === null) at("amount", tDelay("max"));
    }
  } else if (cfg.mode === "until_date") {
    if (cfg.date_field_id !== undefined && cfg.date_field_id !== "") {
      if (!isUuid(cfg.date_field_id)) at("date_field_id", tDelay("invalid"));
    } else if (dateInstant(cfg.date, "UTC") === null) {
      at("date", tDelay("invalid"));
    }
    const offset = cfg.offset_minutes;
    if (offset !== undefined && (typeof offset !== "number" || !Number.isInteger(offset) || Math.abs(offset) > SMART_DELAY_MAX_OFFSET_MINUTES)) at("offset_minutes", tDelay("invalid"));
  } else {
    at("mode", tDelay("invalid"));
  }
  if (cfg.send_window !== undefined && cfg.send_window !== null && !sendWindowOf(cfg.send_window)) at("send_window", tDelay("invalid"));
  if (cfg.timezone !== undefined && cfg.timezone !== "" && !isValidTimeZone(cfg.timezone)) at("timezone", tFlows("conditionBadTimezone"));
  if (cfg.contact_timezone !== undefined && typeof cfg.contact_timezone !== "boolean") at("contact_timezone", tFlows("conditionBadTimezone"));
  // A long wait usually ends with the 24-hour window closed (a warning, not a block). Instagram then
  // sends nothing; WhatsApp refuses any message but an approved template.
  const longest = maxWaitMs(cfg);
  const long = longest === null || longest > INSTAGRAM_LONG_WAIT_MS;
  if (long && scopeIncludes(scope, "instagram")) at("mode", tDelay("instagramWarning"), "warning");
  if (long && scopeIncludes(scope, "whatsapp")) at("mode", tDelay("whatsappWarning"), "warning");
  if (long && scopeIncludes(scope, "messenger")) at("mode", tDelay("messengerWarning"), "warning");
  return issues;
}

/**
 * Row 8 (P3 B5): the AI step runs on both channels, but "grow followers" is
 * met only by Instagram's follow fact. On a WhatsApp or Messenger flow it could never be
 * met (an error); on a flow for both channels it is given up on WhatsApp only
 * after the step's answer limit (a warning).
 */
function growFollowersIssues(node: NodeInput, scope?: FlowChannelScope | null): Stage5Issue[] {
  const goals = Array.isArray(node.config?.goals) ? node.config.goals : [];
  if (!goals.some((g) => g && typeof g === "object" && (g as Record<string, unknown>).type === "grow_followers")) return [];
  if (!scopeIncludes(scope, "whatsapp") && scope !== "messenger") return [];
  return [{ severity: scopeIncludes(scope, "instagram") ? "warning" : "error", scope: "node", node_key: node.node_key, field: "goals",
    message: tGoals("errors.instagramOnly") }];
}

/** Goal-driven AI (Stage 5): up to three goals, a finish port, and the task list's limits. */
function aiGoalIssues(node: NodeInput, knownKeys: ReadonlySet<string>): Stage5Issue[] {
  const cfg = node.config;
  const issues: Stage5Issue[] = [];
  const at = (field: string, message: string) => issues.push({ severity: "error", scope: "node", node_key: node.node_key, field, message });
  const goals = cfg.goals;
  if (goals !== undefined && goals !== null) {
    if (!Array.isArray(goals) || goals.length > AI_GOAL_LIMITS.goals) at("goals", tGoals("limit"));
    else {
      goals.forEach((raw, i) => {
        const g = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        if (!(AI_GOAL_TYPES as readonly unknown[]).includes(g.type)) return at(`goals.${i}`, tGoals("invalid"));
        if (g.type === "share_link" && !/^https?:\/\/[^\s]{1,2000}$/i.test(str(g.url))) at(`goals.${i}.url`, tGoals("invalid"));
        if (g.type === "capture_lead") {
          const fields = Array.isArray(g.fields) ? g.fields : [];
          const known = (f: unknown) => (AI_LEAD_FIELDS as readonly unknown[]).includes(f)
            || (typeof f === "string" && f.startsWith("custom:") && isUuid(f.slice("custom:".length)));
          if (!fields.length || fields.length > AI_GOAL_LIMITS.leadFields || !fields.every(known)) at(`goals.${i}.fields`, tGoals("invalid"));
          if (g.on_refusal !== "handoff" && g.on_refusal !== "continue") at(`goals.${i}.on_refusal`, tGoals("invalid"));
        }
      });
      if (goals.length) issues.push(...nextIssue(node, knownKeys, "finish_next", true));
    }
  }
  if (cfg.goal_text !== undefined && (typeof cfg.goal_text !== "string" || cfg.goal_text.length > AI_GOAL_LIMITS.goalTextChars)) at("goal_text", tGoals("invalid"));
  if (cfg.context !== undefined && (typeof cfg.context !== "string" || cfg.context.length > AI_GOAL_LIMITS.contextChars)) at("context", tGoals("invalid"));
  const tasks = cfg.tasks;
  if (tasks !== undefined && (!Array.isArray(tasks) || tasks.length > AI_GOAL_LIMITS.tasks || !tasks.every((task) => {
    const k = (task && typeof task === "object" ? task : {}) as Record<string, unknown>;
    const saveOk = k.save_to === undefined || (Boolean(k.save_to) && typeof k.save_to === "object"
      && validSaveTarget((k.save_to as Record<string, unknown>).target, (k.save_to as Record<string, unknown>).key));
    return typeof k.text === "string" && k.text.trim() !== "" && k.text.length <= AI_GOAL_LIMITS.taskChars && saveOk;
  }))) at("tasks", tGoals("invalid"));
  return issues;
}

/**
 * A condition rule's Stage 5 subject key: a system fact, a segment or
 * sequence id, a step of this flow, or a workspace field key. Null when fine
 * (or the subject is not a Stage 5 one).
 */
export function stage5SubjectProblem(rule: Record<string, unknown>, knownKeys: ReadonlySet<string>): string | null {
  const key = rule.subject_key;
  switch (rule.subject) {
    case "system":
      return (SYSTEM_FACTS as readonly unknown[]).includes(key) ? null : tFlows("conditionNeedsSubjectKey");
    case "segment":
    case "sequence":
      return isUuid(key) ? null : tFlows("conditionNeedsSubjectKey");
    case "link_click":
      return typeof key === "string" && NODE_KEY.test(key) && knownKeys.has(key) ? null : tFlows("conditionNeedsSubjectKey");
    case "workspace_field":
      return typeof key === "string" && WORKSPACE_FIELD_KEY.test(key) ? null : tFlows("conditionNeedsSubjectKey");
    default:
      return null;
  }
}

/** Buy buttons need the payments capability (known on the server at publish). */
export function buyButtonIssues(node: NodeInput, paymentsAvailable: boolean | undefined): Stage5Issue[] {
  if (paymentsAvailable !== false) return [];
  const cards = node.node_type === "send_card" ? [node.config.card] : node.node_type === "send_gallery" && Array.isArray(node.config.cards) ? node.config.cards : [];
  const buy = cards.some((card) => Array.isArray((card as { buttons?: unknown } | null)?.buttons)
    && (card as { buttons: Array<{ type?: unknown }> }).buttons.some((b) => b?.type === "buy"));
  return buy ? [{ severity: "error", scope: "node", node_key: node.node_key, field: node.node_type === "send_card" ? "card.buttons" : "cards",
    message: getT("Flows.buyButton")("needsPayments") }] : [];
}

/** A discount code needs the shop checkout, or nobody could use it (known on the server at publish). */
export function discountCodeIssues(node: NodeInput, checkoutOpen: boolean | undefined): Stage5Issue[] {
  if (checkoutOpen !== false || !makesDiscountCodes(node.config)) return [];
  return [{ severity: "error", scope: "node", node_key: node.node_key, field: node.node_type === "actions" ? "actions" : "on_success_actions",
    message: tActions("discountCodeNeedsShop") }];
}
