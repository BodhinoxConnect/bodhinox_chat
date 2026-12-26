// A05: the map pin form, "Skip if we already know the answer" and the returning customer rule, as static markup with a
// key-echoing translator. Typing, saving and the keyboard are in e2e/flow-extra-steps.spec.ts.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ editor: {} as Record<string, unknown> }));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (ns?: string) => (key: string) => `${ns ? `${ns}.` : ""}${key}`,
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
import { LocationStepForm, pointConfig } from "./location-step-form";
import { ConditionForm, QuestionForm } from "./question-forms";

const t = ((key: string) => `form.${key}`) as never;
const noop = () => {};
const node = (node_type: BuilderNode["node_type"], config: Record<string, unknown>): BuilderNode => ({ node_key: "n1", node_type, config });
const editor = (over: Record<string, unknown> = {}) => {
  h.editor = { channelScope: "whatsapp", extraSteps: true, issues: [], nodeTypes: [], state: { nodes: [] }, ...over };
};
const issue = (field: string, severity = "error") => ({ issues: [{ severity, scope: "node", node_key: "n1", field, message: `problem with ${field}` }] });
beforeEach(() => editor());

describe("map pin", () => {
  const form = (config: Record<string, unknown>) => renderToStaticMarkup(<LocationStepForm node={node("send_location", config)} allNodes={[]} onUpdateConfig={noop} t={t} />);

  it("reads a point or a full Google Maps link, and stores nothing else", () => {
    expect(pointConfig("17.4126, 78.4482")).toEqual({ latitude: 17.4126, longitude: 78.4482 });
    expect(pointConfig("https://www.google.com/maps/place/Shop/@12.9,77.5,15z/data=!3d12.97!4d77.59")).toEqual({ latitude: 12.97, longitude: 77.59 });
    for (const text of ["", "17,41", "95.5, 10.5", "{{vars.place}}", "https://maps.app.goo.gl/abc"]) expect(pointConfig(text)).toEqual({ latitude: "", longitude: "" });
  });

  it("shows the stored point, also one saved as text, with a link to check it", () => {
    const html = form({ latitude: "12.97", longitude: 77.59, name: "Shop {{vars.city}}", address: "MG Road" });
    expect(html).toContain('value="12.97, 77.59"');
    expect(html).toContain("query=12.97,77.59");
    expect(html).toContain('value="Shop {{vars.city}}"');
    expect(html).not.toContain('aria-invalid="true"');
  });

  it.each(["latitude", "name", "address"])("shows the publish check's problem at %s", (field) => {
    editor(issue(field));
    const html = form({ latitude: "", longitude: "" });
    expect(html).toContain(`problem with ${field}`);
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
  });

  it.each(["name", "address"])("does not show a warning as an error at %s", (field) => {
    editor(issue(field, "warning"));
    const html = form({ latitude: 17.4, longitude: 78.4, [field]: "{{vars.city}}" });
    expect(html).not.toContain("problem with");
    expect(html).not.toContain('aria-invalid="true"');
  });
});

describe("skip if we already know the answer", () => {
  const form = (config: Record<string, unknown> = {}, instagram = false) =>
    renderToStaticMarkup(<QuestionForm node={node("collect_input", { prompt_text: "Name?", var_key: "name", ...config })} allNodes={[]} onUpdateConfig={noop} t={t} instagram={instagram} />);

  it("is offered with where to save the answer, on WhatsApp and Instagram", () => {
    expect(form()).toContain("Flows.saveTo.skipKnown");
    expect(form()).toContain("Flows.saveTo.label");
    editor({ channelScope: "instagram" });
    expect(form({}, true)).toContain("Flows.saveTo.skipKnown");
    expect(form({}, true).match(/Flows\.saveTo\.label/g)).toHaveLength(1);
  });

  it("shows nothing new with the switch off or on website chat, except a tick to take off", () => {
    for (const over of [{ extraSteps: false }, { channelScope: "webchat" }]) {
      editor(over);
      expect(form()).not.toContain("Flows.saveTo");
      expect(form({ skip_if_known: true })).toContain("Flows.saveTo.skipKnown");
    }
  });

  it("shows where the answer is saved with the switch off, once it is set", () => {
    editor({ extraSteps: false });
    const html = form({ save_to: { target: "contact_field", key: "email" } });
    expect(html).toContain("Flows.saveTo.label");
    expect(html).not.toContain("Flows.saveTo.skipKnown");
  });

  it("warns that a saved name may be the profile name, and shows its problem in place", () => {
    expect(form({ save_to: { target: "contact_field", key: "email" } })).not.toContain("skipKnownName");
    expect(form({ save_to: { target: "contact_field", key: "name" } })).toContain("Flows.saveTo.skipKnownName");
    editor(issue("skip_if_known"));
    expect(form({ skip_if_known: true })).toContain("problem with skip_if_known");
  });
});

describe("new or returning customer", () => {
  const rule = { subject: "system", subject_key: "returning", operator: "equals", value: "false" };
  const form = (config: Record<string, unknown>, scope: "whatsapp" | "instagram" = "whatsapp") =>
    renderToStaticMarkup(<ConditionForm node={node("condition", config)} allNodes={[]} onUpdateConfig={noop} t={t} scope={scope} />);

  it("is one yes/no choice on WhatsApp, with what it means", () => {
    const html = form({ rules: [rule] });
    expect(html).toContain('aria-label="Flows.conditions.systemFacts.returning"');
    expect(html).toMatch(/aria-checked="true"[^>]*>Flows\.conditions\.returningNo/);
    expect(html).toContain("Flows.conditions.returningHelp");
    expect(html).not.toContain('id="n1-rule-0-key"');
  });

  it("is one of the system fields on Instagram, and keeps its name when the switch goes off", () => {
    editor({ channelScope: "instagram", extraSteps: false });
    const html = form({ rules: [rule] }, "instagram");
    expect(html).toContain('id="n1-rule-0-key"');
    expect(html).toContain("Flows.conditions.systemFacts.returning");
  });

  it("shows a problem at its own rule, also for a condition from before rules", () => {
    editor(issue("rules.1.subject_key"));
    const html = form({ rules: [{ subject: "tag", subject_key: "x", operator: "present" }, rule] });
    expect(html).toContain('<p id="n1-rule-1-error"');
    expect(html).not.toContain('<p id="n1-rule-0-error"');
    editor(issue("subject_key"));
    expect(form(rule)).toContain('<p id="n1-rule-0-error"');
    editor(issue("rules.0.subject_key", "warning"));
    expect(form({ rules: [{ subject: "var", subject_key: "city", operator: "present" }] })).not.toContain("problem with");
  });
});
