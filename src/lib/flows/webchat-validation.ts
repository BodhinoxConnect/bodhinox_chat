// left-e: publish checks for a website chat flow (channel_scope 'webchat'), called by validate.ts. Pure and
// client-safe, like validate.ts: the builder shows the same issues the server refuses on publish. Which
// triggers and steps a website chat has at all is channelScopeIssues' job (lib/channels/capabilities.ts).
import { getT } from "@/lib/i18n/translate";
import { WEBCHAT_WHEN, type FlowTriggerType } from "./types";

const t = getT("Flows.webchat");

export interface WebchatIssue {
  severity: "error" | "warning";
  scope: "trigger" | "node";
  node_key?: string;
  field?: string;
  message: string;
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
  }
  return issues;
}
