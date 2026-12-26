// A06: up to 12 paths (115) and "Use the contact's own time zone" (146) in the step forms, as static markup with a
// key-echoing translator, with the switch on and off.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ editor: {} as Record<string, unknown> }));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (ns?: string) => (key: string, values?: Record<string, unknown>) => `${ns ? `${ns}.` : ""}${key}${values ? JSON.stringify(values) : ""}`,
  useLocale: () => "en",
}));
vi.mock("@/lib/auth/client", async (original) => ({
  ...(await original<typeof import("@/lib/auth/client")>()),
  authFetch: vi.fn(async () => new Response("{}", { status: 503 })),
}));
vi.mock("../flow-editor-state", async (original) => ({
  ...(await original<typeof import("../flow-editor-state")>()),
  useFlowEditor: () => h.editor,
  useOptionalFlowEditor: () => h.editor,
}));

import type { BuilderNode } from "../shared";
import { ConditionForm } from "./question-forms";
import { RandomizerForm } from "./randomizer-form";
import { contactZonePatch, fromLocalInput, SmartDelayForm, toLocalInput } from "./smart-delay-form";

const noop = () => {};
const node = (node_type: BuilderNode["node_type"], config: Record<string, unknown>): BuilderNode => ({ node_key: "n1", node_type, config });
const editor = (over: Record<string, unknown> = {}) => {
  h.editor = { channelScope: "whatsapp", stepOptions: true, issues: [], nodeTypes: [], state: { nodes: [] }, ...over };
};
beforeEach(() => editor());

describe("random split", () => {
  const form = (count: number) => renderToStaticMarkup(<RandomizerForm allNodes={[]} onUpdateConfig={noop}
    node={node("randomizer", { paths: [..."ABCDEFGHIJKLM"].slice(0, count).map((id, i) => ({ id, weight: i ? 7 : 100 - 7 * (count - 1), next_node_key: "x" })) })} />);
  const addDisabled = (html: string) => /<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*addPath/.test(html);

  it("takes 12 paths while the switch is on, and says that changes move contacts", () => {
    expect(addDisabled(form(7))).toBe(false);
    expect(addDisabled(form(12))).toBe(true);
    expect(form(12)).not.toContain("randomizer.limit");
    expect(form(13)).toContain("randomizer.limit{&quot;max&quot;:12}");
    expect(form(2)).toContain("Flows.nodes.randomizer.pathsMove");
  });

  it("stays at 6 while the switch is off, and says so at a flow with more", () => {
    editor({ stepOptions: false });
    expect(addDisabled(form(5))).toBe(false);
    expect(addDisabled(form(6))).toBe(true);
    expect(form(6)).not.toContain("randomizer.limit");
    expect(form(7)).toContain("randomizer.limit{&quot;max&quot;:6}");
    expect(form(6)).not.toContain("pathsMove");
  });
});

describe("the contact's own time zone", () => {
  const LABEL = "Flows.contactTimezone.label";
  const delay = (config: Record<string, unknown>) => renderToStaticMarkup(<SmartDelayForm node={node("smart_delay", config)} allNodes={[]} onUpdateConfig={noop} instagram={false} />);
  const condition = (config: Record<string, unknown>, scope: "whatsapp" | "webchat" = "whatsapp") =>
    renderToStaticMarkup(<ConditionForm node={node("condition", config)} allNodes={[]} onUpdateConfig={noop} t={((key: string) => key) as never} scope={scope} />);
  const time = { subject: "time", subject_key: "", operator: "between", value: "09:00", value2: "18:00" };
  const hours = { mode: "duration", amount: 1, unit: "hours", send_window: { from: "09:00", to: "18:00", weekdays: [] } };

  it("is offered where a time of day matters", () => {
    expect(delay(hours)).toContain(LABEL);
    expect(delay({ mode: "until_date" })).toContain(LABEL);
    expect(delay({ mode: "duration", amount: 1, unit: "hours" })).not.toContain(LABEL);
    expect(condition({ rules: [time] })).toContain(LABEL);
    expect(condition({ rules: [{ subject: "tag", subject_key: "x", operator: "present" }] })).not.toContain(LABEL);
  });

  it("is not offered with the switch off or on website chat, except a tick to take off", () => {
    for (const over of [{ stepOptions: false }, { channelScope: "webchat" }]) {
      editor(over);
      expect(delay(hours)).not.toContain(LABEL);
      expect(condition({ rules: [time] })).not.toContain(LABEL);
      expect(delay({ ...hours, contact_timezone: true })).toContain(LABEL);
      expect(condition({ rules: [time], contact_timezone: true })).toContain(LABEL);
    }
  });

  it("keeps the wall time of a fixed date when the tick changes", () => {
    const stored = fromLocalInput("2027-02-01T09:00", "Asia/Kolkata");
    expect(stored).toBe("2027-02-01T03:30:00.000Z");
    const on = contactZonePatch({ date: stored }, true, "Asia/Kolkata");
    expect(on).toEqual({ contact_timezone: true, date: "2027-02-01T09:00" });
    expect(toLocalInput(on.date, "America/New_York")).toBe("2027-02-01T09:00");
    expect(contactZonePatch(on, false, "Asia/Kolkata")).toEqual({ contact_timezone: undefined, date: stored });
    expect(contactZonePatch({}, true, "Asia/Kolkata")).toEqual({ contact_timezone: true });
  });
});
