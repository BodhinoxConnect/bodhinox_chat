// left-e: publish checks for a website chat flow (channel_scope 'webchat'), called by validate.ts. Pure and
// client-safe, like validate.ts: the builder shows the same issues the server refuses on publish. Which
// triggers and steps a website chat has at all is channelScopeIssues' job (lib/channels/capabilities.ts).
import { getT } from "@/lib/i18n/translate";
import { webchatConfigProblem, type NodeAvailability, type WebchatConfigProblem } from "@/lib/channels/capabilities";
import { WEBCHAT_MAX_TEXT } from "@/lib/webchat/config";
import { returningRuleFields } from "./conditions";
import { WEBCHAT_WHEN, type FlowNodeType, type FlowTriggerType } from "./types";

const t = getT("Flows.webchat");

export interface WebchatIssue {
  severity: "error" | "warning";
  scope: "trigger" | "node";
  node_key?: string;
  field?: string;
  message: string;
}

const STEP_PROBLEMS: Record<WebchatConfigProblem, [field: string, message: string]> = {
  media_type: ["media_url", "issueMediaType"],
  link_buttons: ["link_buttons", "issueLinkButtons"],
  save_phone: ["save_to", "issueSavePhone"],
  on_success_actions: ["on_success_actions", "issueOnSuccess"],
  ai_goals: ["goals", "issueAiGoals"],
};

/** What to change in a step a website chat has but cannot run as set up; null when the step fits or is not offered there at all. */
export function webchatStepIssue(node: { node_key: string; node_type: string; config: Record<string, unknown> | null },
  availability: NodeAvailability): WebchatIssue | null {
  const at = (field: string, message: string): WebchatIssue => ({ severity: "error", scope: "node", node_key: node.node_key, field, message });
  // An error, unlike Instagram's warning: the send refuses a longer message and the run would fail.
  if (availability.ok) return availability.warning === "text_over_limit"
    ? at(node.node_type === "collect_input" ? "prompt_text" : "text", t("issueTextTooLong", { max: WEBCHAT_MAX_TEXT })) : null;
  const problem = webchatConfigProblem(node.node_type as FlowNodeType, node.config ?? {});
  return problem ? at(STEP_PROBLEMS[problem][0], t(STEP_PROBLEMS[problem][1])) : null;
}

export function webchatIssues(
  flow: { trigger_type: FlowTriggerType; trigger_config: Record<string, unknown> | null | undefined },
  nodes: readonly { node_key: string; node_type: string; config: Record<string, unknown> | null }[],
): WebchatIssue[] {
  const issues: WebchatIssue[] = [];
  const config = flow.trigger_config ?? {};
  // "By meaning" is an AI call for every message of an anonymous visitor.
  if (flow.trigger_type === "keyword" && config.match_type === "intent")
    issues.push({ severity: "error", scope: "trigger", field: "trigger_config.match_type", message: t("issueIntent") });
  if (flow.trigger_type === "first_inbound_message" && config.webchat_when !== undefined && !(WEBCHAT_WHEN as readonly unknown[]).includes(config.webchat_when))
    issues.push({ severity: "error", scope: "trigger", field: "trigger_config.webchat_when", message: t("issueWhen") });
  for (const node of nodes) {
    // The widget shows a document as its file name only.
    if (node.node_type === "send_media" && node.config?.media_type === "document" && typeof node.config.caption === "string" && node.config.caption.trim())
      issues.push({ severity: "warning", scope: "node", node_key: node.node_key, field: "caption", message: t("issueCaption") });
    // A05: a visitor is not proven to be the contact, so what is stored must not steer or fill the chat.
    if (node.node_type === "collect_input" && node.config?.skip_if_known === true)
      issues.push({ severity: "error", scope: "node", node_key: node.node_key, field: "skip_if_known", message: t("issueKnownAnswer") });
    for (const field of returningRuleFields(node))
      issues.push({ severity: "error", scope: "node", node_key: node.node_key, field, message: t("issueReturning") });
  }
  return issues;
}
