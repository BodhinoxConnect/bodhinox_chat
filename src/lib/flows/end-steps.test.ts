import { describe, expect, it } from "vitest";
import { withEndStep, withoutEndSteps } from "./end-steps";
import { listFlowTemplates } from "./templates";
import { validateFlowForActivation } from "./validate";

type N = { node_key: string; node_type: string; config: Record<string, unknown> };
const n = (node_key: string, node_type: string, config: Record<string, unknown> = {}): N => ({ node_key, node_type, config });

describe("withoutEndSteps", () => {
  it("drops End steps and empties every port that led to one", () => {
    const nodes = [
      n("start", "start", { next_node_key: "ask" }),
      n("ask", "send_buttons", { text: "Pick", buttons: [{ reply_id: "a", title: "A", next_node_key: "done" }, { reply_id: "b", title: "B", next_node_key: "bye" }] }),
      n("bye", "send_message", { text: "Bye", next_node_key: "done" }),
      n("check", "condition", { true_next: "done", false_next: "bye" }),
      n("book", "book_appointment", { success_next: "bye", unavailable_next: "done", cancelled_next: "done" }),
      n("done", "end"),
    ];
    const out = withoutEndSteps(nodes, "start");
    expect(out.map((x) => x.node_key)).toEqual(["start", "ask", "bye", "check", "book"]);
    expect(out[1].config.buttons).toEqual([{ reply_id: "a", title: "A", next_node_key: "" }, { reply_id: "b", title: "B", next_node_key: "bye" }]);
    expect(out[2].config.next_node_key).toBe("");
    expect(out[3].config).toEqual({ true_next: "", false_next: "bye" });
    expect(out[4].config).toEqual({ success_next: "bye", unavailable_next: "", cancelled_next: "" });
  });

  it("keeps an End step a skip, timeout, attempts-used-up or Failed path needs, the entry, or the Start step's", () => {
    for (const field of ["skip_next", "after_timeout", "exhausted_next", "failure_next", "failed_next"]) {
      const nodes = [n("start", "start", { next_node_key: "q" }), n("q", "collect_input", { next_node_key: "done", [field]: "done" }), n("done", "end")];
      expect(withoutEndSteps(nodes, "start")).toBe(nodes);
    }
    const startToEnd = [n("start", "start", { next_node_key: "done" }), n("done", "end")];
    expect(withoutEndSteps(startToEnd, "start")).toBe(startToEnd);
    const entryEnd = [n("done", "end")];
    expect(withoutEndSteps(entryEnd, "done")).toBe(entryEnd);
  });

  it("returns the same array when there is no End step", () => {
    const nodes = [n("start", "start", { next_node_key: "hi" }), n("hi", "send_message", { text: "Hi" })];
    expect(withoutEndSteps(nodes, "start")).toBe(nodes);
  });

  it("an old flow without its End step still publishes", () => {
    const nodes = withoutEndSteps([
      n("start", "start", { next_node_key: "ask" }),
      n("ask", "collect_input", { prompt_text: "Name?", var_key: "name", next_node_key: "done" }),
      n("done", "end"),
    ], "start");
    const flow = { name: "Old", trigger_type: "manual" as const, trigger_config: {}, entry_node_id: "start" };
    expect(validateFlowForActivation(flow, nodes).filter((i) => i.severity === "error")).toEqual([]);
  });
});

describe("withEndStep", () => {
  it("names a new End step from each empty top-level port, for shape matching", () => {
    const out = withEndStep([n("start", "start", { next_node_key: "hi" }), n("hi", "send_message", { text: "Hi", next_node_key: "" })]);
    expect(out).toEqual([
      n("start", "start", { next_node_key: "hi" }),
      n("hi", "send_message", { text: "Hi", next_node_key: "end" }),
      n("end", "end"),
    ]);
  });

  it("leaves a flow that has a step called end as it is", () => {
    const nodes = [n("hi", "send_message", { next_node_key: "" }), n("end", "end")];
    expect(withEndStep(nodes)).toEqual(nodes);
  });
});

describe("templates", () => {
  it("carry no End step unless a port that must name a step needs one", () => {
    for (const template of listFlowTemplates()) {
      const ends = template.nodes.filter((node) => node.node_type === "end");
      expect(withoutEndSteps(template.nodes, template.entry_node_id), template.slug).toBe(template.nodes);
      for (const end of ends) {
        expect(JSON.stringify(template.nodes.map((node) => node.config)), template.slug).toContain(`"${end.node_key}"`);
      }
    }
  });
});
