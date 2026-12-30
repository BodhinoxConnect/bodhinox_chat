// Go-live checks: the Instagram-to-WhatsApp hand-over warning and the order
// "Set live" walks through a flow's errors.
import { describe, expect, it } from "vitest";

import type { ValidationIssue } from "@/lib/flows/validate";
import { connectChannelIssues, issueId, nextIssueToReveal, revealOf } from "./go-live";
import type { BuilderNode } from "./shared";

const connect = (key: string, flowId: string): BuilderNode => ({ node_key: key, node_type: "connect_flow", config: { flow_id: flowId } });
const targets = [
  { id: "wa", name: "WA follow-up", channel_scope: "whatsapp" as const },
  { id: "ig", name: "IG follow-up", channel_scope: "instagram" as const },
  { id: "both", name: "Legacy", channel_scope: "any" as const },
  { id: "web", name: "Site greeting", channel_scope: "webchat" as const },
  { id: "unknown", name: "Old row" },
];
const message = (name: string, scope: string) => `to ${name} (${scope})`;

describe("connectChannelIssues", () => {
  it("warns when an Instagram flow hands over to a WhatsApp-only automation", () => {
    const issues = connectChannelIssues([connect("next", "wa")], "instagram", targets, message);
    expect(issues).toEqual([{ severity: "warning", scope: "node", node_key: "next", field: "flow_id", message: "to WA follow-up (whatsapp)" }]);
  });

  it("names a website chat target as website chat, not WhatsApp", () => {
    expect(connectChannelIssues([connect("next", "web")], "instagram", targets, message).map((i) => i.message)).toEqual(["to Site greeting (webchat)"]);
  });

  it("says nothing for Instagram or both-channel targets, unknown channels, or a WhatsApp flow", () => {
    const nodes = [connect("a", "ig"), connect("b", "both"), connect("c", "unknown"), connect("d", "missing")];
    expect(connectChannelIssues(nodes, "instagram", targets, message)).toEqual([]);
    expect(connectChannelIssues([connect("a", "wa")], "whatsapp", targets, message)).toEqual([]);
    expect(connectChannelIssues([connect("a", "wa")], "any", targets, message)).toEqual([]);
  });

  it("only looks at Start-another-automation steps, and never blocks publishing", () => {
    const send: BuilderNode = { node_key: "s", node_type: "send_message", config: { flow_id: "wa" } };
    expect(connectChannelIssues([send], "instagram", targets, message)).toEqual([]);
    const issues = connectChannelIssues([connect("a", "wa"), connect("b", "wa")], "instagram", targets, message);
    expect(issues.every((i) => i.severity === "warning")).toBe(true);
  });
});

describe("steps into and out of Messenger", () => {
  const all = [...targets, { id: "ms", name: "Page follow-up", channel_scope: "messenger" as const }];
  const action = (field: string, flowId: string): BuilderNode => ({ node_key: "act", node_type: field === "actions" ? "actions" : "collect_input",
    config: { [field]: [{ type: "add_tag", tag_id: "t" }, { type: "start_flow", flow_id: flowId }] } });

  it("warns for a step and an action, whichever side is Messenger", () => {
    for (const scope of ["whatsapp", "instagram", "any", null] as const)
      expect(connectChannelIssues([connect("next", "ms"), action("actions", "ms")], scope, all, message).map((i) => i.field), String(scope)).toEqual(["flow_id", "actions.1"]);
    for (const id of ["wa", "ig", "both", "web"]) expect(connectChannelIssues([connect("next", id)], "messenger", all, message), id).toHaveLength(1);
    expect(connectChannelIssues([action("on_success_actions", "wa")], "messenger", all, message).map((i) => i.field)).toEqual(["on_success_actions.1"]);
  });

  it("says nothing between Messenger flows, and nothing new without Messenger", () => {
    expect(connectChannelIssues([connect("next", "ms"), action("actions", "ms"), connect("old", "unknown")], "messenger", all, message)).toEqual([]);
    expect(connectChannelIssues([action("actions", "wa")], "instagram", all, message)).toEqual([]);
    expect(connectChannelIssues([connect("next", "web")], "whatsapp", all, message)).toEqual([]);
  });
});

describe("nextIssueToReveal", () => {
  const issues: ValidationIssue[] = [
    { severity: "error", scope: "flow", field: "name", message: "Name it" },
    { severity: "warning", scope: "node", node_key: "w", message: "Just a warning" },
    { severity: "error", scope: "trigger", field: "keywords", message: "Add a keyword" },
    { severity: "error", scope: "node", node_key: "ask", field: "prompt_text", message: "Write the question" },
  ];

  it("walks the errors in order on each press, skipping warnings, and wraps round", () => {
    const first = nextIssueToReveal(issues, null);
    expect(first).toMatchObject({ index: 0, total: 3, issue: { message: "Name it" } });
    const second = nextIssueToReveal(issues, issueId(first!.issue));
    expect(second?.issue.message).toBe("Add a keyword");
    const third = nextIssueToReveal(issues, issueId(second!.issue));
    expect(third?.issue.message).toBe("Write the question");
    expect(nextIssueToReveal(issues, issueId(third!.issue))?.issue.message).toBe("Name it");
  });

  it("starts again from the first error once the one shown was fixed, and returns null when ready", () => {
    const fixed = issues.filter((i) => i.message !== "Add a keyword");
    expect(nextIssueToReveal(fixed, issueId(issues[2]))?.issue.message).toBe("Name it");
    expect(nextIssueToReveal(issues.filter((i) => i.severity === "warning"), null)).toBeNull();
  });

  it("sends a step error to its step, a trigger error to the trigger, the rest to the flow", () => {
    expect(revealOf(issues[3], 4)).toEqual({ target: "node", key: "ask", field: "prompt_text", seq: 4 });
    expect(revealOf(issues[2], 1)).toEqual({ target: "trigger", field: "keywords", seq: 1 });
    expect(revealOf(issues[0], 2)).toEqual({ target: "flow", field: "name", seq: 2 });
  });
});
