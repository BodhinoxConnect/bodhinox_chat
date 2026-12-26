import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RulesIntoFlowsState } from "@/hooks/use-rules-into-flows";
import en from "../../../../messages/en.json";

const h = vi.hoisted(() => ({ rif: { enabled: false, hasRules: null as boolean | null, loading: false } as RulesIntoFlowsState }));
vi.mock("@/hooks/use-rules-into-flows", () => ({ useRulesIntoFlows: () => h.rif }));
vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/lib/data/client", () => ({ createClient: () => ({ from: () => ({ select: () => ({ order: () => new Promise(() => {}) }) }) }) }));
const TAG = "11111111-1111-4111-8111-111111111111";
const FIELD = "22222222-2222-4222-8222-222222222222";
const MEMBER = "33333333-3333-4333-8333-333333333333";
const SEGMENT = "44444444-4444-4444-8444-444444444444";
vi.mock("../forms/use-pickers", () => ({
  useUserTags: () => [{ id: TAG, name: "VIP" }],
  useCustomFields: () => [{ id: FIELD, field_name: "Plan" }],
  useAssignableMembers: () => [{ user_id: MEMBER, full_name: "Asha", role: "agent" }],
  useSegments: () => [{ id: SEGMENT, name: "Buyers" }],
}));

import { RULES_INTO_FLOWS_TRIGGERS, type FlowTriggerType } from "@/lib/flows/types";
import { validateFlowForActivation } from "@/lib/flows/validate";
import { triggerSentence } from "@/components/automation/trigger-sentence";
import { triggerTypesForScope } from "../flow-editor-state";
import { defaultTriggerConfig } from "./ig-trigger-config";
import { TriggerForm } from "./trigger-form";
import { triggerDetail, triggerPickerGroups } from "./trigger-stack";
import {
  parseReplyIds,
  setAssignee,
  setAudienceCustomField,
  setAudienceSegment,
  setAudienceType,
  setChangedField,
  setDateField,
  setDateHour,
  setDateYearly,
  setDaysBefore,
  setOncePerContact,
  setScheduleTimezone,
  toggleAudienceTag,
} from "./rules-into-flows-config";

type Config = Record<string, unknown>;
const SEVEN = [...RULES_INTO_FLOWS_TRIGGERS] as FlowTriggerType[];

/** The validator's trigger issues for a flow starting on `type` with `config`. */
function triggerIssues(type: FlowTriggerType, config: Config, scope: "whatsapp" | "instagram" = "whatsapp") {
  return validateFlowForActivation({ name: "f", trigger_type: type, trigger_config: config, entry_node_id: "a", channel_scope: scope },
    [{ node_key: "a", node_type: "end", config: {} }]).filter((i) => i.scope === "trigger");
}

const render = (type: FlowTriggerType, config: Config, instagramOnly = false) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
    <TriggerForm type={type} config={config} onChange={() => {}} instagramOnly={instagramOnly} shareToStoryOn={false} />
  </NextIntlClientProvider>,
);

beforeEach(() => { h.rif = { enabled: false, hasRules: null, loading: false }; });

describe("Rules into Flows trigger picker (V1 P3 row 10c)", () => {
  it("hides the 7 triggers while the switch is off or loading: today's picker exactly", () => {
    for (const scope of ["whatsapp", "instagram", "any"] as const) {
      const off = triggerTypesForScope(scope);
      for (const type of SEVEN) expect(off).not.toContain(type);
      expect(triggerTypesForScope(scope, false)).toEqual(off);
    }
  });

  it("offers them per channel with the switch on, after today's triggers", () => {
    const wa = triggerTypesForScope("whatsapp", true);
    for (const type of SEVEN) expect(wa).toContain(type);
    expect(wa.slice(0, triggerTypesForScope("whatsapp").length)).toEqual(triggerTypesForScope("whatsapp"));
    // A date flow is business-initiated: WhatsApp only.
    const ig = triggerTypesForScope("instagram", true);
    expect(ig).not.toContain("contact_date");
    for (const type of SEVEN.filter((x) => x !== "contact_date")) expect(ig).toContain(type);
    expect(triggerTypesForScope("any", true)).not.toContain("contact_date");
  });

  it("lists the contact events and the schedule under Contacts, message and tap under the channel", () => {
    const groups = triggerPickerGroups(SEVEN, "whatsapp");
    const of = (type: FlowTriggerType) => groups.find((g) => g.options.some((o) => o.type === type))?.group;
    for (const type of ["tag_removed", "field_changed", "conversation_assigned", "contact_date", "schedule"] as const) expect(of(type)).toBe("contact");
    expect(of("message_received")).toBe("whatsapp");
    expect(of("button_reply")).toBe("whatsapp");
    expect(triggerPickerGroups(["button_reply"], "instagram")[0].group).toBe("instagram");
  });
});

describe("Rules into Flows trigger settings write what the validator reads", () => {
  it("tag_removed: a tag is required", () => {
    expect(triggerIssues("tag_removed", defaultTriggerConfig("tag_removed"))).not.toHaveLength(0);
    expect(triggerIssues("tag_removed", { ...defaultTriggerConfig("tag_removed"), tag_id: TAG })).toEqual([]);
  });

  it("field_changed: a built-in field or custom:<id>", () => {
    expect(triggerIssues("field_changed", defaultTriggerConfig("field_changed"))).toEqual([]);
    expect(triggerIssues("field_changed", setChangedField({}, "email"))).toEqual([]);
    expect(triggerIssues("field_changed", setChangedField({}, `custom:${FIELD}`))).toEqual([]);
    expect(triggerIssues("field_changed", setChangedField({}, "phone"))).not.toHaveLength(0);
  });

  it("conversation_assigned: any member, or one member", () => {
    const one = setAssignee(defaultTriggerConfig("conversation_assigned"), MEMBER);
    expect(one).toEqual({ agent_id: MEMBER });
    expect(triggerIssues("conversation_assigned", one)).toEqual([]);
    expect(setAssignee(one, null)).toEqual({});
    expect(triggerIssues("conversation_assigned", setAssignee(one, null))).toEqual([]);
  });

  it("contact_date: a date field, yearly and a 0-23 start hour", () => {
    expect(triggerIssues("contact_date", defaultTriggerConfig("contact_date"))).not.toHaveLength(0);
    let config = setDateField(defaultTriggerConfig("contact_date"), FIELD);
    config = setDateHour(setDateYearly(config, false), 23);
    expect(config).toEqual({ field_id: FIELD, yearly: false, hour: 23 });
    expect(triggerIssues("contact_date", config)).toEqual([]);
    // An out-of-range hour is never written.
    expect(setDateHour(config, 24)).toBe(config);
  });

  it("contact_date: days before; an emptied number stays invalid instead of turning into on the day", () => {
    const base = setDateField(defaultTriggerConfig("contact_date"), FIELD);
    expect(setDaysBefore(base, 7)).toEqual({ ...base, days_before: 7 });
    expect(setDaysBefore(setDaysBefore(base, 7), null)).toEqual(base);
    for (const empty of [Number(""), NaN, -3]) expect(setDaysBefore(base, empty)).toEqual({ ...base, days_before: 0 });
  });

  it("message_received: no settings", () => {
    expect(defaultTriggerConfig("message_received")).toEqual({});
    expect(triggerIssues("message_received", {}, "instagram")).toEqual([]);
  });

  it("button_reply: 1-20 exact ids", () => {
    expect(triggerIssues("button_reply", defaultTriggerConfig("button_reply"))).not.toHaveLength(0);
    const ids = parseReplyIds(" yes, menu_1 ,yes,, ");
    expect(ids).toEqual(["yes", "menu_1"]);
    expect(triggerIssues("button_reply", { reply_ids: ids })).toEqual([]);
    const many = parseReplyIds(Array.from({ length: 30 }, (_, i) => `id${i}`).join(","));
    expect(many).toHaveLength(20);
    expect(triggerIssues("button_reply", { reply_ids: many })).toEqual([]);
  });

  it("schedule: a cron, an optional time zone, an explicit audience and once per contact", () => {
    // No audience until the author picks one.
    expect(triggerIssues("schedule", defaultTriggerConfig("schedule"))).not.toHaveLength(0);
    const base = defaultTriggerConfig("schedule");
    const all = setOncePerContact(setScheduleTimezone(setAudienceType(base, "all"), "Asia/Kolkata"), true);
    expect(all).toEqual({ schedule: "0 9 * * *", timezone: "Asia/Kolkata", audience: { type: "all" }, once_per_contact: true });
    expect(triggerIssues("schedule", all)).toEqual([]);
    expect(setOncePerContact(setScheduleTimezone(all, " "), false)).toEqual({ schedule: "0 9 * * *", audience: { type: "all" } });

    const tags = toggleAudienceTag(setAudienceType(base, "tags"), TAG, true);
    expect(triggerIssues("schedule", tags)).toEqual([]);
    expect(triggerIssues("schedule", toggleAudienceTag(tags, TAG, false))).not.toHaveLength(0);

    const field = setAudienceCustomField(setAudienceCustomField(setAudienceType(base, "custom_field"), { fieldId: FIELD }), { operator: "contains", value: "gold" });
    expect(field.audience).toEqual({ type: "custom_field", customField: { fieldId: FIELD, operator: "contains", value: "gold" } });
    expect(triggerIssues("schedule", field)).toEqual([]);

    expect(triggerIssues("schedule", setAudienceType(base, "segment"))).not.toHaveLength(0);
    expect(triggerIssues("schedule", setAudienceSegment(base, SEGMENT))).toEqual([]);
    expect(triggerIssues("schedule", { ...all, schedule: "every day" })).not.toHaveLength(0);
  });
});

describe("Rules into Flows trigger forms", () => {
  it("shows a copied draft's trigger read-only with a note while the switch is off", () => {
    const html = render("tag_removed", { tag_id: TAG });
    expect(html).toContain('data-testid="rules-into-flows-off"');
    expect(html).toContain("Rules into Flows is off for this workspace for now");
    expect(html).toMatch(/<fieldset[^>]*disabled/);
    expect(html).toContain("VIP");
  });

  it("is editable with no note while the switch is on; no note while still loading", () => {
    h.rif = { enabled: true, hasRules: true, loading: false };
    const on = render("tag_removed", { tag_id: TAG });
    expect(on).not.toContain("rules-into-flows-off");
    expect(on).not.toMatch(/<fieldset[^>]*disabled/);
    h.rif = { enabled: false, hasRules: null, loading: true };
    const loading = render("tag_removed", { tag_id: TAG });
    expect(loading).not.toContain("rules-into-flows-off");
    expect(loading).toMatch(/<fieldset[^>]*disabled/);
  });

  it("renders a form for each of the 7, with the event-flow line on the event-run ones", () => {
    h.rif = { enabled: true, hasRules: true, loading: false };
    const configs: Record<string, Config> = {
      tag_removed: { tag_id: TAG }, field_changed: { field: `custom:${FIELD}` }, conversation_assigned: { agent_id: MEMBER },
      contact_date: { field_id: FIELD, yearly: true, hour: 9 }, message_received: {}, button_reply: { reply_ids: ["yes", "menu_1"] },
      schedule: { schedule: "0 9 * * 1", audience: { type: "segment", segmentId: SEGMENT }, once_per_contact: true },
    };
    for (const type of SEVEN) {
      const html = render(type, configs[type]);
      expect(html).toContain('data-testid="rules-into-flows-trigger"');
      expect(html.includes('data-testid="event-run-note"')).toBe(type !== "button_reply");
    }
    expect(render("field_changed", configs.field_changed)).toContain("Plan");
    expect(render("conversation_assigned", configs.conversation_assigned)).toContain("Asha");
    expect(render("conversation_assigned", {})).toContain("Any member");
    expect(render("contact_date", configs.contact_date)).toContain("09:00");
    expect(render("contact_date", configs.contact_date)).toContain("Send template");
    expect(render("button_reply", configs.button_reply)).toContain("yes, menu_1");
    const schedule = render("schedule", configs.schedule);
    expect(schedule).toContain("0 9 * * 1");
    expect(schedule).toContain("Buyers");
    expect(schedule).toContain("Send template");
    expect(render("schedule", configs.schedule, true)).not.toContain("Send template");
  });
});

describe("Days before the date (backlog 73)", () => {
  const day: Config = { field_id: FIELD, yearly: true, hour: 9 };
  const on = { enabled: true, hasRules: true, loading: false };

  it("switch off: the form is as before; on: it offers the choice", () => {
    h.rif = on;
    expect(render("contact_date", day)).not.toContain("trigger-date-when");
    h.rif = { ...on, dateDaysBefore: true };
    const html = render("contact_date", day);
    expect(html).toContain("trigger-date-when");
    expect(html).toContain("On the day");
    expect(html).not.toContain("trigger-days-before");
  });

  it("shows the number with its hint; a stored one stays visible, locked and explained while the switch is off", () => {
    h.rif = { ...on, dateDaysBefore: true };
    const html = render("contact_date", { ...day, days_before: 7 });
    expect(html).toContain('value="7"');
    expect(html).toContain("Starts the chosen number of days before");
    expect(html).toContain("1 to 365");
    expect(html).not.toMatch(/<input[^>]*id="trigger-days-before"[^>]*disabled/);
    expect(render("contact_date", { ...day, days_before: 0 })).toMatch(/<input[^>]*id="trigger-days-before"[^>]*value=""/);
    h.rif = on;
    const off = render("contact_date", { ...day, days_before: 7 });
    expect(off).toContain("so this flow does not start");
    expect(off).toMatch(/<input[^>]*id="trigger-days-before"/);
    expect(off.match(/<input[^>]*id="trigger-days-before"[^>]*>/)![0]).toContain("disabled");
  });

  it("the lists show the days as a chip", () => {
    expect(triggerSentence("contact_date", { ...day, days_before: 7 }).chips).toEqual([{ key: "daysBefore", count: 7 }]);
    expect(triggerSentence("contact_date", day).chips).toEqual([]);
  });
});

describe("Rules into Flows trigger text", () => {
  it("reads as a sentence in the lists, with reply ids and the cron as chips", () => {
    expect(triggerSentence("tag_removed", { tag_id: TAG })).toMatchObject({ when: "tagRemoved" });
    expect(triggerSentence("contact_date", {})).toMatchObject({ when: "contactDate" });
    expect(triggerSentence("message_received", {})).toMatchObject({ when: "messageReceived" });
    expect(triggerSentence("button_reply", { reply_ids: ["yes"] })).toMatchObject({ when: "buttonReply", chips: [{ text: "yes" }] });
    expect(triggerSentence("schedule", { schedule: "0 9 * * 1" })).toMatchObject({ when: "schedule", chips: [{ text: "0 9 * * 1" }] });
    expect(triggerDetail({ trigger_type: "button_reply", config: { reply_ids: ["a", "b"] } })).toBe("a, b");
    expect(triggerDetail({ trigger_type: "schedule", config: { schedule: "0 9 * * 1" } })).toBe("0 9 * * 1");
    for (const type of SEVEN) {
      expect((en.Flows.listRow.triggerTypes as Record<string, string>)[type]).toBeTruthy();
    }
  });
});
