import { describe, expect, it } from "vitest";

import { DATE_ANSWER_DEFAULTS } from "./date-answer";
import { validateFlowForActivation, type FlowValidationContext } from "./validate";

const flow = { name: "F", trigger_type: "keyword" as const, trigger_config: { keywords: ["book"] }, entry_node_id: "start" };
type N = { node_key: string; node_type: string; config: Record<string, unknown> };

const graph = (config: Record<string, unknown>): N[] => [
  { node_key: "start", node_type: "start", config: { next_node_key: "ask" } },
  { node_key: "ask", node_type: "collect_input", config: { prompt_text: "Which day?", var_key: "date", validation: "date", next_node_key: "ok", ...config } },
  { node_key: "ok", node_type: "send_message", config: { text: "See you {{vars.date_text}}", next_node_key: "done" } },
  { node_key: "done", node_type: "end", config: {} },
];
const issues = (config: Record<string, unknown>, context?: FlowValidationContext) =>
  validateFlowForActivation(flow, graph(config), context).filter((i) => i.node_key === "ask" && i.field?.startsWith("date_"));

describe("Date answer options in the flow check", () => {
  it("accepts the recommended setup, and {{vars.date_text}} counts as a saved answer", () => {
    expect(validateFlowForActivation(flow, graph(DATE_ANSWER_DEFAULTS)).filter((i) => i.severity === "error")).toEqual([]);
  });

  it("an old date step with none of the options is checked as before", () => {
    expect(issues({})).toEqual([]);
  });

  it("refuses unknown quick choices and an out-of-range max", () => {
    expect(issues({ date_quick: ["yesterday"] })).toEqual([expect.objectContaining({ severity: "error", field: "date_quick" })]);
    expect(issues({ date_quick: ["today", "today"] })).toEqual([expect.objectContaining({ severity: "error", field: "date_quick" })]);
    expect(issues({ date_quick: "today" })).toEqual([expect.objectContaining({ severity: "error", field: "date_quick" })]);
    for (const bad of [0, 366, 2.5, "60"]) {
      expect(issues({ date_max_days: bad })).toEqual([expect.objectContaining({ severity: "error", field: "date_max_days" })]);
    }
    expect(issues({ date_max_days: 1 })).toEqual([]);
    expect(issues({ date_max_days: 365 })).toEqual([]);
    expect(issues({ date_window: "past" })).toEqual([expect.objectContaining({ severity: "error" })]);
    expect(issues({ date_calendar: "yes" })).toEqual([expect.objectContaining({ severity: "error" })]);
  });

  it("the calendar while it is not Ready is a warning, never an error, so Set live is not blocked", () => {
    expect(issues(DATE_ANSWER_DEFAULTS, { dateCalendarReady: false }))
      .toEqual([expect.objectContaining({ severity: "warning", field: "date_calendar" })]);
    expect(issues(DATE_ANSWER_DEFAULTS, { dateCalendarReady: true })).toEqual([]);
    // Unknown (the builder without the status): nothing.
    expect(issues(DATE_ANSWER_DEFAULTS)).toEqual([]);
    expect(issues({ ...DATE_ANSWER_DEFAULTS, date_calendar: false }, { dateCalendarReady: false })).toEqual([]);
  });

  it("a prompt sent with date buttons keeps WhatsApp's interactive body limit", () => {
    const long = "x".repeat(1100);
    const promptIssues = (config: Record<string, unknown>) => validateFlowForActivation(flow, graph({ prompt_text: long, ...config }))
      .filter((i) => i.field === "prompt_text");
    expect(promptIssues(DATE_ANSWER_DEFAULTS)).toHaveLength(1);
    expect(promptIssues({})).toEqual([]);
  });
});
