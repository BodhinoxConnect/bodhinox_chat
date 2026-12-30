/**
 * Go-live checks the editor adds on top of the publish validator
 * (lib/flows/validate.ts), and where "Set live" takes the author when the
 * flow is not ready.
 *
 * - connectChannelIssues: an Instagram flow whose "Start another automation"
 *   step goes to a WhatsApp-only (or website chat) automation. The engine stops such a run
 *   (unavailable_on_channel): the contact came from Instagram and may have no
 *   WhatsApp number. A warning, so it never blocks publishing. The same for a step or action
 *   between a Messenger flow and any other channel's (v2.3-g).
 * - nextIssueToReveal: "Set live" on a flow with errors jumps to one error at
 *   a time, cycling through them on each press.
 */

import { scopeIncludes } from "@/lib/channels/capabilities";
import type { FlowChannelScope } from "@/lib/flows/types";
import type { ValidationIssue } from "@/lib/flows/validate";
import type { BuilderNode } from "./shared";

/** A flow the "Start another automation" step can go to (use-pickers.ts loads these). */
export interface ConnectTarget {
  id: string;
  name: string;
  channel_scope?: FlowChannelScope | null;
}

/** Warnings for Start-another-automation steps of an Instagram flow that go to a WhatsApp-only or website chat flow, and for steps and actions into or out of Messenger. */
export function connectChannelIssues(
  nodes: readonly BuilderNode[],
  scope: FlowChannelScope | null | undefined,
  targets: readonly ConnectTarget[],
  message: (target: string, scope: FlowChannelScope) => string,
): ValidationIssue[] {
  const byId = new Map(targets.map((f) => [f.id, f]));
  const issues: ValidationIssue[] = [];
  const check = (node: BuilderNode, field: string, flowId: unknown, action = false) => {
    const target = typeof flowId === "string" ? byId.get(flowId) : undefined;
    // Unknown channel (not loaded yet, or an old row): say nothing rather than guess.
    if (!target?.channel_scope) return;
    const acrossMessenger = (scope === "messenger") !== (target.channel_scope === "messenger");
    const offInstagram = !action && scope === "instagram" && !scopeIncludes(target.channel_scope, "instagram");
    if (acrossMessenger || offInstagram)
      issues.push({ severity: "warning", scope: "node", node_key: node.node_key, field, message: message(target.name, target.channel_scope) });
  };
  for (const node of nodes) {
    if (node.node_type === "connect_flow") check(node, "flow_id", node.config.flow_id);
    for (const field of ["actions", "on_success_actions"]) {
      const actions = node.config[field];
      if (Array.isArray(actions)) actions.forEach((a: { type?: unknown; flow_id?: unknown } | null, i) => { if (a?.type === "start_flow") check(node, `${field}.${i}`, a.flow_id, true); });
    }
  }
  return issues;
}

/** Where a revealed issue sends the editor: its step, the trigger, or the flow's name. */
export interface IssueReveal {
  target: "node" | "trigger" | "flow";
  key?: string;
  field?: string;
  /** Counts reveals, so pressing Set live again on the same issue is still seen. */
  seq: number;
}

/** Identifies an issue across re-validations (issues are recomputed on every edit). */
export function issueId(issue: ValidationIssue): string {
  return [issue.scope, issue.node_key ?? "", issue.field ?? "", issue.message].join("|");
}

/**
 * The error "Set live" shows next: the one after the error shown last time
 * (`previousId`), wrapping round; the first error when that one was fixed or
 * nothing was shown yet.
 */
export function nextIssueToReveal(issues: readonly ValidationIssue[], previousId: string | null): { issue: ValidationIssue; index: number; total: number } | null {
  const errors = issues.filter((i) => i.severity === "error");
  if (!errors.length) return null;
  const previous = previousId === null ? -1 : errors.findIndex((i) => issueId(i) === previousId);
  const index = previous >= 0 && previous + 1 < errors.length ? previous + 1 : 0;
  return { issue: errors[index], index, total: errors.length };
}

/** The editor destination of an issue. */
export function revealOf(issue: ValidationIssue, seq: number): IssueReveal {
  if (issue.node_key) return { target: "node", key: issue.node_key, field: issue.field, seq };
  if (issue.scope === "trigger") return { target: "trigger", field: issue.field, seq };
  return { target: "flow", field: issue.field, seq };
}
