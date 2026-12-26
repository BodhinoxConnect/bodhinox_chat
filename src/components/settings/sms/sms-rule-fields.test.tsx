// v2.3-b: the SMS side of a store rule, as static markup with a key-echoing translator, before the template list is read.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (ns?: string) => Object.assign((key: string) => `${ns ? `${ns}.` : ""}${key}`, { has: () => true }),
}));
vi.mock("@/lib/auth/client", async (original) => ({ ...(await original<typeof import("@/lib/auth/client")>()), authFetch: vi.fn(async () => new Response("{}", { status: 503 })) }));
vi.mock("@/hooks/use-can", () => ({ useCan: () => true }));

import { RuleChannel, SmsRuleFields } from "./sms-rule-fields";

const fields = (reminders: boolean) => renderToStaticMarkup(
  <SmsRuleFields id="r" value={{ smsTemplateId: "", variableMap: {} }} onChange={() => {}} fields={["order_number"]} fieldLabel={(f) => f} disabled={false} reminders={reminders} />);

it("names both ways to send, and shows which one is chosen", () => {
  const html = renderToStaticMarkup(<RuleChannel value="sms" onChange={() => {}} disabled={false} />);
  expect(html).toContain("WhatsApp");
  expect(html).toMatch(/aria-checked="true"[^>]*>(?:(?!<\/button>).)*Integrations\.commerceRules\.sms\.sms/);
});

it("labels the template, and says that later cart reminders are WhatsApp only", () => {
  expect(fields(false)).toContain('for="r-sms-template"');
  expect(fields(false)).not.toContain("noReminders");
  expect(fields(true)).toContain("Integrations.commerceRules.sms.noReminders");
});
