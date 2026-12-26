/**
 * Pure rules behind the Rules-into-Flows trigger forms (V1 P3 row 10c): each
 * writer returns exactly the config shape the publish validator
 * (src/lib/flows/validate.ts) and the engine (contact-event-start.ts,
 * schedule-start.ts) read. No React and no I/O.
 */

import { WRITABLE_CONTACT_FIELDS } from "@/lib/contacts/writable-fields";

type Config = Record<string, unknown>;

/** The built-in fields a field_changed trigger can name; a custom field is `custom:<id>`. */
export const CHANGE_FIELDS = WRITABLE_CONTACT_FIELDS;

/** The local hour a date flow starts from when none is set (as contact-event-start.ts). */
export const DEFAULT_DATE_HOUR = 9;

/** Reply ids a button_reply trigger holds at most, and the length of each (as the validator). */
export const REPLY_ID_LIMITS = { ids: 20, chars: 256 } as const;

export type ScheduleAudienceType = "all" | "tags" | "custom_field" | "segment";
export type CustomFieldOperator = "is" | "is_not" | "contains";

const without = (config: Config, key: string): Config => {
  const next = { ...config };
  delete next[key];
  return next;
};

/** field_changed: a built-in field or `custom:<custom field id>`. */
export function setChangedField(config: Config, field: string): Config {
  return { ...config, field };
}

/** conversation_assigned: only assignments to this member, or (null) any member. */
export function setAssignee(config: Config, agentId: string | null): Config {
  return agentId ? { ...config, agent_id: agentId } : without(config, "agent_id");
}

/** contact_date: which date custom field. */
export function setDateField(config: Config, fieldId: string): Config {
  return { ...config, field_id: fieldId };
}

/** contact_date: the day and month every year, or the exact date once. */
export function setDateYearly(config: Config, yearly: boolean): Config {
  return { ...config, yearly };
}

/** contact_date: the local start hour, 0-23. */
export function setDateHour(config: Config, hour: number): Config {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? { ...config, hour } : config;
}

/** contact_date: start this many days before the date, or (null) on the day. An empty or odd number is kept as 0, which publishing refuses: it never turns into "on the day". */
export function setDaysBefore(config: Config, days: number | null): Config {
  return days === null ? without(config, "days_before") : { ...config, days_before: Number.isFinite(days) ? Math.max(0, Math.trunc(days)) : 0 };
}

/** The start hour a date trigger shows (the default when none is stored). */
export function dateHourOf(config: Config): number {
  const hour = config.hour;
  return typeof hour === "number" && Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_DATE_HOUR;
}

/** button_reply: comma-separated ids, trimmed, without duplicates, each within the length cap, at most 20. */
export function parseReplyIds(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(",")) {
    const id = raw.trim().slice(0, REPLY_ID_LIMITS.chars);
    if (!id || out.includes(id) || out.length >= REPLY_ID_LIMITS.ids) continue;
    out.push(id);
  }
  return out;
}

/** schedule: the cron expression (five fields), as typed. */
export function setSchedule(config: Config, schedule: string): Config {
  return { ...config, schedule };
}

/** schedule: an IANA time zone; empty falls back to AUTOMATION_TIMEZONE, then UTC. */
export function setScheduleTimezone(config: Config, zone: string): Config {
  const value = zone.trim();
  return value ? { ...config, timezone: value } : without(config, "timezone");
}

/** schedule: skip contacts this flow already ran for. */
export function setOncePerContact(config: Config, on: boolean): Config {
  return on ? { ...config, once_per_contact: true } : without(config, "once_per_contact");
}

/** The audience a schedule trigger holds, as a plain record. */
export function audienceOf(config: Config): Record<string, unknown> | null {
  const a = config.audience;
  return a && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : null;
}

/** schedule: starts a new audience of `type` (the rules' scheduled audience shape). */
export function setAudienceType(config: Config, type: ScheduleAudienceType): Config {
  const audience = type === "tags" ? { type, tagIds: [] }
    : type === "custom_field" ? { type, customField: { fieldId: "", operator: "is", value: "" } }
      : type === "segment" ? { type, segmentId: "" }
        : { type };
  return { ...config, audience };
}

/** schedule (tags audience): picks or un-picks a tag. */
export function toggleAudienceTag(config: Config, tagId: string, on: boolean): Config {
  const audience = audienceOf(config);
  const ids = Array.isArray(audience?.tagIds) ? (audience.tagIds as unknown[]).filter((id): id is string => typeof id === "string") : [];
  const tagIds = on ? (ids.includes(tagId) ? ids : [...ids, tagId]) : ids.filter((id) => id !== tagId);
  return { ...config, audience: { type: "tags", tagIds } };
}

/** schedule (custom field audience): changes the field, the comparison or the value. */
export function setAudienceCustomField(config: Config, patch: Partial<{ fieldId: string; operator: CustomFieldOperator; value: string }>): Config {
  const current = audienceOf(config)?.customField as Record<string, unknown> | undefined;
  const customField = {
    fieldId: typeof current?.fieldId === "string" ? current.fieldId : "",
    operator: current?.operator === "is_not" || current?.operator === "contains" ? current.operator : "is",
    value: typeof current?.value === "string" ? current.value : "",
    ...patch,
  };
  return { ...config, audience: { type: "custom_field", customField } };
}

/** schedule (segment audience): the saved segment. */
export function setAudienceSegment(config: Config, segmentId: string): Config {
  return { ...config, audience: { type: "segment", segmentId } };
}
