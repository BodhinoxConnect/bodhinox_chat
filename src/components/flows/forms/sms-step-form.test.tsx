// v2.3-b: the Send SMS form, as static markup with a key-echoing translator: what a stored step shows before the template list is read.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ editor: {} as Record<string, unknown> }));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (ns?: string) => Object.assign((key: string) => `${ns ? `${ns}.` : ""}${key}`, { has: () => true }),
  useLocale: () => "en",
}));
vi.mock("@/lib/auth/client", async (original) => ({ ...(await original<typeof import("@/lib/auth/client")>()), authFetch: vi.fn(async () => new Response("{}", { status: 503 })) }));
vi.mock("@/hooks/use-can", () => ({ useCan: () => true }));
vi.mock("../flow-editor-state", async (original) => ({
  ...(await original<typeof import("../flow-editor-state")>()), useFlowEditor: () => h.editor, useOptionalFlowEditor: () => h.editor,
}));

import type { SmsStepTemplate } from "@/lib/flows/sms-step";
import { SmsStepForm, startValues } from "./sms-step-form";

const template: SmsStepTemplate = { name: "Sale", body: "Hi {#alphanumeric#}. Stop: {#url#}", category: "promotional", url_host: "app.test",
  variables: [{ name: "customer", tag: "alphanumeric" }, { name: "stop", tag: "url" }] };
const form = (config: Record<string, unknown>) => renderToStaticMarkup(
  <SmsStepForm node={{ node_key: "n1", node_type: "send_sms", config }} allNodes={[]} onUpdateConfig={() => {}} t={((key: string) => `form.${key}`) as never} />);
const step = (values: Record<string, unknown>) => form({ sms_template_id: "t1", template, values });
beforeEach(() => { h.editor = { channelScope: "whatsapp", issues: [], nodeTypes: [], state: { nodes: [] } }; });

describe("Send SMS form", () => {
  it("shows the stored template, a labelled value field, and the text with the sample person", () => {
    const html = step({ customer: { type: "static", value: "{{contact.name}}" }, stop: { type: "stop_link" } });
    expect(html).toContain("Hi Priya. Stop: [stop]");
    const id = /<label for="([^"]+)"[^>]*>customer</.exec(html)?.[1];
    expect(html).toContain(`id="${id}"`);
    expect(html).toContain("Campaigns.sms.promoRule");
    expect(html).not.toContain("Campaigns.sms.stopTitle");
  });

  it("warns when a promotional SMS has no stop link, and when the sample person's value does not fit", () => {
    const html = step({ customer: { type: "static", value: "{{contact.phone}}" }, stop: { type: "static", value: "https://app.test/x" } });
    expect(html).toContain("Campaigns.sms.stopTitle");
    expect(html).toContain("Flows.builder.smsForm.sampleProblem");
  });

  it("shows the check's error at the field", () => {
    h.editor.issues = [{ severity: "error", scope: "node", node_key: "n1", field: "values.customer", message: "Enter a value" }];
    expect(step({})).toContain("Enter a value");
  });

  it("starts a picked template with our stop link only when it allows our address, and keeps what was typed", () => {
    expect(startValues(template, { customer: { type: "static", value: "Asha" } }, "app.test")).toEqual({ customer: { type: "static", value: "Asha" }, stop: { type: "stop_link" } });
    expect(startValues(template, {}, "other.test").stop).toEqual({ type: "static", value: "" });
  });
});
