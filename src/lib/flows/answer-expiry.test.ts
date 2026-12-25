import { describe, expect, it } from "vitest";
import { ANSWER_EXPIRY_MAX_HOURS, answerExpiry, isValidExpiryHours } from "./answer-expiry";
import { nodeTimeout } from "./engine/helpers";
import { extraPorts } from "./edges";
import { findAutoAdvancingCycles, validateFlowForActivation } from "./validate";

const flow = { name: "Expiry", trigger_type: "keyword" as const, trigger_config: { keywords: ["hi"] }, entry_node_id: "start" };
const ask = (config: Record<string, unknown>, node_type = "collect_input") =>
  ({ node_key: "ask", node_type, config: { prompt_text: "Your email?", var_key: "email", next_node_key: "ok", ...config } });
const nodes = (askNode: ReturnType<typeof ask>) => [
  { node_key: "start", node_type: "start", config: { next_node_key: "ask" } },
  askNode,
  { node_key: "ok", node_type: "send_message", config: { text: "Thanks", next_node_key: "done" } },
  { node_key: "late", node_type: "send_message", config: { text: "We missed you", next_node_key: "done" } },
  { node_key: "done", node_type: "end", config: {} },
];
const issues = (askNode: ReturnType<typeof ask>, fallback_policy?: unknown) =>
  validateFlowForActivation({ ...flow, ...(fallback_policy === undefined ? {} : { fallback_policy }) }, nodes(askNode))
    .filter((i) => i.node_key === "ask");

describe("answer expiry (pure)", () => {
  it("accepts whole hours from 1 to 168 only", () => {
    expect([1, 24, ANSWER_EXPIRY_MAX_HOURS].every(isValidExpiryHours)).toBe(true);
    expect([0, -1, 1.5, 169, "2", null, undefined, Number.NaN].some(isValidExpiryHours)).toBe(false);
  });

  it("applies only to a question with a wired exhausted_next", () => {
    expect(answerExpiry("collect_input", { expire_after_hours: 2, exhausted_next: "late" })).toEqual({ hours: 2, next: "late" });
    expect(answerExpiry("collect_input", { expire_after_hours: 2 })).toBeNull();
    expect(answerExpiry("collect_input", { expire_after_hours: 200, exhausted_next: "late" })).toBeNull();
    expect(answerExpiry("ask_media", { expire_after_hours: 2, exhausted_next: "late" })).toBeNull();
  });
});

describe("nodeTimeout with an answer expiry", () => {
  it("is the reply timeout through exhausted_next, marked expired", () => {
    expect(nodeTimeout({ expire_after_hours: 3, exhausted_next: "late" }, "collect_input")).toEqual({ minutes: 180, next: "late", expired: true });
  });

  it("leaves steps saved before unchanged: no expiry, no timer", () => {
    expect(nodeTimeout({ prompt_text: "Q", var_key: "v", next_node_key: "ok", max_attempts: 2, exhausted_next: "late" }, "collect_input")).toBeNull();
    expect(nodeTimeout({ timeout_minutes: 30, after_timeout: "late" })).toEqual({ minutes: 30, next: "late" });
    expect(nodeTimeout({ timeout_minutes: 30, after_timeout: "late" }, "collect_input")).toEqual({ minutes: 30, next: "late" });
  });

  it("an explicit reply timeout wins over an expiry; other steps ignore the field", () => {
    expect(nodeTimeout({ timeout_minutes: 30, after_timeout: "t", expire_after_hours: 2, exhausted_next: "late" }, "collect_input"))
      .toEqual({ minutes: 30, next: "t" });
    expect(nodeTimeout({ expire_after_hours: 2, exhausted_next: "late" }, "ask_media")).toBeNull();
    expect(nodeTimeout({ expire_after_hours: 2, exhausted_next: "late" })).toBeNull();
  });
});

describe("validator: answer expiry", () => {
  it("passes a valid expiry with its port, and does not ask for attempts", () => {
    expect(issues(ask({ expire_after_hours: 12, exhausted_next: "late" }))).toEqual([]);
  });

  it("refuses hours out of range or not whole", () => {
    for (const expire_after_hours of [0, 169, 1.5, "6"]) {
      expect(issues(ask({ expire_after_hours, exhausted_next: "late" }))).toEqual(
        [expect.objectContaining({ severity: "error", field: "expire_after_hours" })]);
    }
  });

  it("needs the step to go to when the answer expires", () => {
    expect(issues(ask({ expire_after_hours: 6 }))).toEqual([expect.objectContaining({ severity: "error", field: "exhausted_next" })]);
    expect(issues(ask({ expire_after_hours: 6, exhausted_next: "gone" }))).toEqual(
      [expect.objectContaining({ severity: "error", field: "exhausted_next" })]);
  });

  it("refuses an expiry next to a reply timeout, and on other question types", () => {
    expect(issues(ask({ expire_after_hours: 6, exhausted_next: "late", timeout_minutes: 30, after_timeout: "late" }))).toEqual(
      [expect.objectContaining({ severity: "error", field: "expire_after_hours" })]);
    expect(issues(ask({ expire_after_hours: 6, exhausted_next: "late", max_attempts: 2 }, "ask_media"))).toEqual(
      [expect.objectContaining({ severity: "error", field: "expire_after_hours" })]);
  });

  it("warns when the expiry outlasts the flow's inactivity limit", () => {
    expect(issues(ask({ expire_after_hours: 48, exhausted_next: "late" }), { on_timeout_hours: 24 })).toEqual(
      [expect.objectContaining({ severity: "warning", field: "expire_after_hours" })]);
    expect(issues(ask({ expire_after_hours: 48, exhausted_next: "late" }), { on_timeout_hours: 72 })).toEqual([]);
  });

  it("keeps a step saved before exactly as it was validated", () => {
    expect(issues(ask({}))).toEqual([]);
    expect(issues(ask({ exhausted_next: "late" }))).toEqual([expect.objectContaining({ severity: "warning", field: "exhausted_next" })]);
  });

  it("counts the expiry port as moving on by itself, so a loop through it is caught", () => {
    const loop = [
      { node_key: "start", node_type: "start", config: { next_node_key: "ask" } },
      ask({ expire_after_hours: 1, exhausted_next: "again" }),
      { node_key: "again", node_type: "send_message", config: { text: "Still there?", next_node_key: "ask" } },
      { node_key: "ok", node_type: "end", config: {} },
    ];
    expect(findAutoAdvancingCycles(loop).length).toBeGreaterThan(0);
  });
});

describe("canvas port", () => {
  it("shows the exhausted port for an expiry alone, and leaves other steps alone", () => {
    const node = (config: Record<string, unknown>, node_type = "collect_input") => ({ node_key: "ask", node_type, config }) as Parameters<typeof extraPorts>[0];
    expect(extraPorts(node({ expire_after_hours: 2 }))).toEqual([{ handle: "exhausted", field: "exhausted_next", label: "Answer expired" }]);
    expect(extraPorts(node({ expire_after_hours: 2, max_attempts: 2 }))).toEqual([{ handle: "exhausted", field: "exhausted_next", label: "Attempts used up" }]);
    expect(extraPorts(node({}))).toEqual([]);
    expect(extraPorts(node({ expire_after_hours: 2 }, "ask_media"))).toEqual([]);
  });
});
