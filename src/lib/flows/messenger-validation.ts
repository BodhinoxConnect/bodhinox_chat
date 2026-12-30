// v2.3-g: publish checks for a Facebook Messenger flow (channel_scope 'messenger'), called by validate.ts. Pure and client-safe, like
// validate.ts: the builder shows the same issues the server refuses on publish. Which triggers and steps Messenger has at all is
// channelScopeIssues' job (lib/channels/capabilities.ts).
import { getT } from "@/lib/i18n/translate";
import { messengerConfigProblem, messengerLongText, type MessengerConfigProblem, type NodeAvailability } from "@/lib/channels/capabilities";
import { MESSENGER_LIMITS } from "@/lib/messenger/limits";
import { resolveFallbackMessage } from "./fallback";
import { configCards } from "./instagram-validation";
import type { FlowNodeType } from "./types";

const t = getT("Flows.messenger");

interface Node { node_key: string; node_type: string; config: Record<string, unknown> }

export interface MessengerIssue {
  severity: "error";
  scope: "flow" | "node";
  node_key?: string;
  field: string;
  message: string;
}

const at = (node: Node, field: string, message: string): MessengerIssue => ({ severity: "error", scope: "node", node_key: node.node_key, field, message });

const mediaText = (problem: MessengerConfigProblem) => t(problem === "media_source" ? "issueMediaSource" : "issueMediaType");

/** What to change in a step Messenger has but cannot run as set up; null when the step fits or is not offered there at all. */
export function messengerStepIssue(node: Node, availability: NodeAvailability): MessengerIssue | null {
  // An error, unlike Instagram's warning: the send refuses a longer message and the run would fail.
  if (availability.ok) {
    const field = messengerLongText(node.config ?? {});
    return field ? at(node, field, t("issueTextTooLong", { max: MESSENGER_LIMITS.textChars })) : null;
  }
  const problem = messengerConfigProblem(node.node_type as FlowNodeType, node.config ?? {});
  if (problem === "media_type" || problem === "media_source") return at(node, "media_url", mediaText(problem));
  if (problem === "list") return at(node, "sections", t("issueList", { max: MESSENGER_LIMITS.quickReplies, chars: MESSENGER_LIMITS.quickReplyTitleChars }));
  return null;
}

/** Limits of a supported step, and of the message for an unexpected answer, that hold on Messenger only. */
export function messengerIssues(flow: { fallback_policy?: unknown }, nodes: readonly Node[]): MessengerIssue[] {
  const issues: MessengerIssue[] = [];
  const fallback = resolveFallbackMessage((flow.fallback_policy as { fallback_message?: unknown } | null | undefined)?.fallback_message);
  const media = fallback?.media_type ? messengerConfigProblem("send_media", { ...fallback }) : null;
  if (media)
    issues.push({ severity: "error", scope: "flow", field: "fallback_policy.fallback_message", message: mediaText(media) });
  for (const node of nodes) {
    const cfg = node.config ?? {};
    if (node.node_type === "send_buttons") {
      const text = [cfg.header_text, cfg.text, cfg.footer_text].filter((part): part is string => typeof part === "string" && part.trim() !== "")
        .map((part) => part.trim()).join("\n\n");
      if (text.length > MESSENGER_LIMITS.buttonTextChars) issues.push(at(node, "text", t("issueButtonText", { max: MESSENGER_LIMITS.buttonTextChars })));
    }
    // A payment link has no send path on Messenger.
    configCards(node).forEach((card, i) => {
      if (Array.isArray(card.buttons) && card.buttons.some((button) => (button as { type?: unknown } | null)?.type === "buy"))
        issues.push(at(node, node.node_type === "send_card" ? "card.buttons" : `cards.${i}.buttons`, t("issueBuyButton")));
    });
  }
  return issues;
}
