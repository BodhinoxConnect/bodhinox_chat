// The "Send SMS" step of a flow (v2.3-b). Pure and client-safe: the engine, validator, preview and builder read it here.
// config: { sms_template_id, template: a copy of the template as it was picked (only for the screens), values: per template variable,
// next_node_key, failure_next? }. What is sent is always the saved template itself (lib/sms/automated.ts).
import { fillSmsMarks, smsValueProblem } from "@/lib/sms/render";
import type { SmsCategory, SmsVariable } from "@/lib/sms/types";

export type SmsStepValue = { type: "static"; value: string } | { type: "stop_link" };
export interface SmsStepTemplate { name: string; body: string; category: SmsCategory; variables: SmsVariable[]; url_host: string | null }
/** The workspace's own templates by id, read by the server when a flow goes live. `stop_link`: its web address is the one of our stop link. */
export type SmsTemplateLookup = ReadonlyMap<string, SmsStepTemplate & { archived: boolean; tested: boolean; is_code: boolean; stop_link: boolean }>;

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** The copy kept in the step, or null. */
export function smsStepTemplate(config: Record<string, unknown>): SmsStepTemplate | null {
  const t = record(config.template);
  if (typeof t.name !== "string" || typeof t.body !== "string" || !Array.isArray(t.variables)) return null;
  const variables = t.variables.map(record).filter((v) => typeof v.name === "string" && typeof v.tag === "string") as unknown as SmsVariable[];
  return { name: t.name, body: t.body, variables, category: t.category as SmsCategory, url_host: typeof t.url_host === "string" ? t.url_host : null };
}

export function smsStepValues(config: Record<string, unknown>): Record<string, SmsStepValue> {
  return Object.fromEntries(Object.entries(record(config.values)).flatMap(([name, raw]): [string, SmsStepValue][] => {
    const v = record(raw);
    if (v.type === "stop_link") return [[name, { type: "stop_link" }]];
    return v.type === "static" && typeof v.value === "string" ? [[name, { type: "static", value: v.value }]] : [];
  }));
}

/** A value with {{...}} differs per person, and the customer may have chosen it. */
export const hasPlaceholder = (value: string) => value.includes("{{");

/** The text as the phone preview shows it; a stop link and an empty value show as [variable]. */
export function smsStepText(config: Record<string, unknown>, fill: (text: string) => string): string {
  const template = smsStepTemplate(config);
  const values = smsStepValues(config);
  if (!template) return "";
  return fillSmsMarks(template, (name) => {
    const v = Object.hasOwn(values, name) ? values[name] : undefined;
    return (v?.type === "static" && fill(v.value).trim()) || `[${name}]`;
  });
}

export interface SmsStepProblem { severity: "error" | "warning"; field: string; key: SmsStepProblemKey; values?: Record<string, string> }
export type SmsStepProblemKey = "smsNeedsTemplate" | "smsTemplateMissing" | "smsTemplateArchived" | "smsTemplateCode" | "smsTemplateUntested"
  | "smsNeedsValue" | "smsStopLinkPlace" | "smsStopLinkHost" | "smsValueDoesNotFit" | "smsNoStopLink";

/** What is wrong with the step's template and values. `templates`: only the server has them; without them the step's own copy is judged. */
export function smsStepProblems(config: Record<string, unknown>, templates?: SmsTemplateLookup): SmsStepProblem[] {
  const id = typeof config.sms_template_id === "string" ? config.sms_template_id : "";
  const error = (field: string, key: SmsStepProblemKey, values?: Record<string, string>): SmsStepProblem => ({ severity: "error", field, key, ...(values ? { values } : {}) });
  if (!id) return [error("sms_template_id", "smsNeedsTemplate")];
  const saved = templates?.get(id.toLowerCase());
  if (templates && !saved) return [error("sms_template_id", "smsTemplateMissing")];
  if (saved?.archived) return [error("sms_template_id", "smsTemplateArchived")];
  if (saved?.is_code) return [error("sms_template_id", "smsTemplateCode")];
  const template = saved ?? smsStepTemplate(config);
  if (!template) return [];
  const problems: SmsStepProblem[] = saved && !saved.tested ? [error("sms_template_id", "smsTemplateUntested")] : [];
  const values = smsStepValues(config);
  for (const v of template.variables) {
    const value = Object.hasOwn(values, v.name) ? values[v.name] : undefined;
    const field = `values.${v.name}`;
    if (value?.type === "stop_link") {
      if (v.tag !== "url") problems.push(error(field, "smsStopLinkPlace", { name: v.name }));
      else if (saved && !saved.stop_link) problems.push(error(field, "smsStopLinkHost", { name: v.name }));
    } else if (!value?.value.trim()) problems.push(error(field, "smsNeedsValue", { name: v.name }));
    else if (!hasPlaceholder(value.value) && smsValueProblem(template, v, value.value)) problems.push(error(field, "smsValueDoesNotFit", { name: v.name }));
  }
  if (template.category === "promotional" && !template.variables.some((v) => values[v.name]?.type === "stop_link"))
    problems.push({ severity: "warning", field: "values", key: "smsNoStopLink" });
  return problems;
}
