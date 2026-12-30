"use client";

/**
 * Settings for the Rules-into-Flows triggers (V1 P3 row 10c): tag removed,
 * contact field changed, chat assigned, a date in a contact field, any
 * message, a button or list tap, and a schedule. Each form writes exactly the
 * config the publish validator and the engine read (rules-into-flows-config.ts).
 */

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { useAuth } from "@/hooks/use-auth";
import { authFetch } from "@/lib/auth/client";
import { useRulesIntoFlows } from "@/hooks/use-rules-into-flows";
import { createClient } from "@/lib/data/client";
import { isEventRunTrigger, type FlowTriggerType } from "@/lib/flows/types";
import { DATE_DAYS_BEFORE_MAX } from "@/lib/flows/date-days-before";
import { useAssignableMembers, useCustomFields, useSegments, useUserTags } from "../forms/use-pickers";
import {
  CHANGE_FIELDS,
  audienceOf,
  dateHourOf,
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
  setSchedule,
  setScheduleTimezone,
  toggleAudienceTag,
  type CustomFieldOperator,
  type ScheduleAudienceType,
} from "./rules-into-flows-config";

type Config = Record<string, unknown>;
type Props = { config: Config; onChange: (c: Config) => void };
const label = "text-muted-foreground mb-1 block text-xs";
const help = "text-muted-foreground text-xs";
const note = "text-muted-foreground text-[11px]";
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** "Event flows send and end": under every trigger that starts an event run. */
export function EventRunNote({ type }: { type: FlowTriggerType }) {
  const t = useTranslations("Flows.triggers.rulesIntoFlows");
  return isEventRunTrigger(type) ? <p className={note} data-testid="event-run-note">{t("eventRunNote")}</p> : null;
}

export function TagRemovedTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.rulesIntoFlows.tagRemoved");
  const tags = useUserTags();
  const value = str(config.tag_id);
  const options = [
    ...tags.map((tag) => ({ value: tag.id, label: tag.name })),
    ...(value && !tags.some((tag) => tag.id === value) ? [{ value, label: t("missing") }] : []),
  ];
  return (
    <div className="space-y-3 md:col-span-2">
      <p className={help}>{t("help")}</p>
      <div className="max-w-xs">
        <label htmlFor="trigger-removed-tag" className={label}>{t("tag")}</label>
        <OptionSelect id="trigger-removed-tag" value={value} placeholder={tags.length ? t("pick") : t("none")}
          options={options} onValueChange={(tagId) => onChange({ ...config, tag_id: tagId })} />
      </div>
    </div>
  );
}

export function FieldChangedTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.rulesIntoFlows.fieldChanged");
  const customFields = useCustomFields();
  const value = str(config.field) || "name";
  const known = (CHANGE_FIELDS as readonly string[]).includes(value) || customFields.some((f) => `custom:${f.id}` === value);
  const options = [
    ...CHANGE_FIELDS.map((field) => ({ value: field, label: t(`fields.${field}`) })),
    ...customFields.map((f) => ({ value: `custom:${f.id}`, label: f.field_name, group: t("customFields") })),
    ...(!known ? [{ value, label: t("missing") }] : []),
  ];
  return (
    <div className="space-y-3 md:col-span-2">
      <p className={help}>{t("help")}</p>
      <div className="max-w-xs">
        <label htmlFor="trigger-changed-field" className={label}>{t("field")}</label>
        <OptionSelect id="trigger-changed-field" value={value} options={options} onValueChange={(field) => onChange(setChangedField(config, field))} />
      </div>
    </div>
  );
}

export function ConversationAssignedTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.rulesIntoFlows.conversationAssigned");
  const members = useAssignableMembers();
  const value = str(config.agent_id);
  const options = [
    { value: "", label: t("anyone") },
    ...members.map((m) => ({ value: m.user_id, label: m.full_name || m.user_id })),
    ...(value && !members.some((m) => m.user_id === value) ? [{ value, label: t("missing") }] : []),
  ];
  return (
    <div className="space-y-3 md:col-span-2">
      <p className={help}>{t("help")}</p>
      <div className="max-w-xs">
        <label htmlFor="trigger-assignee" className={label}>{t("member")}</label>
        <OptionSelect id="trigger-assignee" value={value} options={options} onValueChange={(id) => onChange(setAssignee(config, id || null))} />
      </div>
    </div>
  );
}

interface DateField { id: string; field_name: string; field_type?: string | null }

/** The workspace's date custom fields (the only ones a date trigger reads). */
function useDateFields(): DateField[] | null {
  const [fields, setFields] = useState<DateField[] | null>(null);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const { data, error } = await createClient().from<DateField>("custom_fields").select("id,field_name,field_type").order("field_name");
        if (live) setFields(error ? [] : (data ?? []).filter((f) => f.field_type === "date"));
      } catch {
        if (live) setFields([]);
      }
    })();
    return () => { live = false; };
  }, []);
  return fields;
}

/** The workspace time zone (Settings › Workspace), which date flows run in; null until known. */
function useWorkspaceTimeZone(): string | null {
  // A custom role has it from my-access: the inbox settings may be closed to it.
  const known = useAuth().access?.timeZone;
  const [zone, setZone] = useState<string | null>(null);
  useEffect(() => {
    if (known) return;
    let live = true;
    authFetch("/api/inbox/settings", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { settings?: { timezone?: unknown } } | null) => {
        if (live && typeof json?.settings?.timezone === "string") setZone(json.settings.timezone);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [known]);
  return known ?? zone;
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);

export function ContactDateTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.rulesIntoFlows.contactDate");
  const fields = useDateFields();
  const zone = useWorkspaceTimeZone();
  const { dateDaysBefore = false, loading } = useRulesIntoFlows();
  const value = str(config.field_id);
  // Backlog 73: a flow that already has days before keeps showing them while the switch is off, and can only go back to "On the day".
  const before = config.days_before !== undefined;
  const options = [
    ...(fields ?? []).map((f) => ({ value: f.id, label: f.field_name })),
    ...(value && fields && !fields.some((f) => f.id === value) ? [{ value, label: t("missing") }] : []),
  ];
  return (
    <div className="space-y-3 md:col-span-2">
      <p className={help}>{t(before ? "helpBefore" : "help")}</p>
      <div className="max-w-xs">
        <label htmlFor="trigger-date-field" className={label}>{t("field")}</label>
        <OptionSelect id="trigger-date-field" value={value} options={options}
          placeholder={fields === null ? t("loading") : fields.length ? t("pick") : t("none")}
          onValueChange={(id) => onChange(setDateField(config, id))} />
      </div>
      <label className="text-muted-foreground flex items-start gap-2 text-xs">
        <Checkbox className="mt-0.5" checked={config.yearly === true} onCheckedChange={(on) => onChange(setDateYearly(config, on === true))} />
        <span>{t("yearly")}<span className="block text-[11px]">{t("yearlyHint")}</span></span>
      </label>
      {(dateDaysBefore || before) && (
        <div className="space-y-1">
          <div className="flex max-w-xs flex-wrap items-end gap-3">
            <div className="min-w-40 flex-1">
              <label htmlFor="trigger-date-when" className={label}>{t("when")}</label>
              <OptionSelect id="trigger-date-when" value={before ? "before" : "day"}
                options={[{ value: "day", label: t("onTheDay") }, { value: "before", label: t("daysBefore"), disabled: !dateDaysBefore }]}
                onValueChange={(next) => { if ((next === "before") !== before) onChange(setDaysBefore(config, next === "before" ? 7 : null)); }} />
            </div>
            {before && (
              <div className="w-28">
                <label htmlFor="trigger-days-before" className={label}>{t("days")}</label>
                <Input id="trigger-days-before" type="number" inputMode="numeric" min={1} max={DATE_DAYS_BEFORE_MAX} disabled={!dateDaysBefore}
                  aria-describedby="trigger-days-before-hint" className="bg-muted"
                  value={typeof config.days_before === "number" && config.days_before > 0 ? String(config.days_before) : ""}
                  onChange={(e) => onChange(setDaysBefore(config, Number(e.target.value)))} />
              </div>
            )}
          </div>
          {before && <p id="trigger-days-before-hint" className={note}>{t(dateDaysBefore || loading ? "daysHint" : "daysOff", { max: DATE_DAYS_BEFORE_MAX })}</p>}
        </div>
      )}
      <div className="max-w-[10rem]">
        <label htmlFor="trigger-date-hour" className={label}>{t("hour")}</label>
        <OptionSelect id="trigger-date-hour" value={String(dateHourOf(config))}
          options={HOURS.map((h) => ({ value: String(h), label: `${String(h).padStart(2, "0")}:00` }))}
          onValueChange={(h) => onChange(setDateHour(config, Number(h)))} />
      </div>
      <p className={note}>{zone ? t("timezone", { zone }) : t("timezoneUnknown")}</p>
      <p className={note}>{t("templateNote")}</p>
    </div>
  );
}

export function MessageReceivedTriggerFields() {
  const t = useTranslations("Flows.triggers.rulesIntoFlows.messageReceived");
  return <p className={`${help} md:col-span-2`}>{t("help")}</p>;
}

export function ButtonReplyTriggerFields({ config, onChange }: Props) {
  const t = useTranslations("Flows.triggers.rulesIntoFlows.buttonReply");
  const ids = Array.isArray(config.reply_ids) ? config.reply_ids.filter((id): id is string => typeof id === "string") : [];
  // A local draft so commas and spaces survive typing; parsed on blur or Enter.
  const [draft, setDraft] = useState(ids.join(", "));
  const commit = () => {
    const parsed = parseReplyIds(draft);
    setDraft(parsed.join(", "));
    onChange({ ...config, reply_ids: parsed });
  };
  return (
    <div className="space-y-3 md:col-span-2">
      <p className={help}>{t("help")}</p>
      <div>
        <label htmlFor="trigger-reply-ids" className={label}>{t("ids")}</label>
        <Input id="trigger-reply-ids" value={draft} placeholder={t("placeholder")} className="bg-muted font-mono"
          onChange={(e) => setDraft(e.target.value)} onBlur={commit}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } }} />
        <p className={`${note} mt-1`}>{t("hint")}</p>
      </div>
    </div>
  );
}

/** Whether scheduled Instagram automations are on; null when unknown (Instagram off or not loaded). */
function useInstagramScheduled(active: boolean): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    authFetch("/api/instagram/consent-settings", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { features?: { scheduled_automations?: unknown } } | null) => {
        if (live && json) setOn(json.features?.scheduled_automations === true);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [active]);
  return on;
}

const AUDIENCE_TYPES: readonly ScheduleAudienceType[] = ["all", "tags", "custom_field", "segment"];
const OPERATORS: readonly CustomFieldOperator[] = ["is", "is_not", "contains"];

export function ScheduleTriggerFields({ config, onChange, instagram }: Props & { instagram: boolean }) {
  const t = useTranslations("Flows.triggers.rulesIntoFlows.schedule");
  const tags = useUserTags();
  const customFields = useCustomFields();
  const segments = useSegments();
  const instagramScheduled = useInstagramScheduled(instagram);
  const audience = audienceOf(config);
  const type = AUDIENCE_TYPES.find((a) => a === audience?.type) ?? "";
  const tagIds = Array.isArray(audience?.tagIds) ? (audience.tagIds as unknown[]) : [];
  const field = (audience?.customField ?? {}) as Record<string, unknown>;
  return (
    <div className="space-y-3 md:col-span-2">
      <p className={help}>{t("help")}</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="trigger-schedule" className={label}>{t("cron")}</label>
          <Input id="trigger-schedule" value={str(config.schedule)} placeholder="0 9 * * 1" className="bg-muted font-mono"
            onChange={(e) => onChange(setSchedule(config, e.target.value))} />
          <p className={`${note} mt-1`}>{t("cronHint")}</p>
        </div>
        <div>
          <label htmlFor="trigger-schedule-zone" className={label}>{t("timezone")}</label>
          <Input id="trigger-schedule-zone" value={str(config.timezone)} placeholder="Asia/Kolkata" className="bg-muted"
            onChange={(e) => onChange(setScheduleTimezone(config, e.target.value))} />
          <p className={`${note} mt-1`}>{t("timezoneHint")}</p>
        </div>
      </div>
      <div className="max-w-xs">
        <label htmlFor="trigger-schedule-audience" className={label}>{t("audience")}</label>
        <OptionSelect id="trigger-schedule-audience" value={type} placeholder={t("audienceChoose")}
          options={AUDIENCE_TYPES.map((a) => ({ value: a, label: t(`audiences.${a}`) }))}
          onValueChange={(next) => next && onChange(setAudienceType(config, next as ScheduleAudienceType))} />
      </div>
      {type === "tags" && (
        <fieldset className="max-h-40 space-y-1 overflow-auto rounded border border-border p-2 text-xs">
          <legend className="px-1 text-muted-foreground">{t("tagsLegend")}</legend>
          {!tags.length && <p className="text-muted-foreground">{t("noTags")}</p>}
          {tags.map((tag) => (
            <label key={tag.id} className="flex items-center gap-2">
              <Checkbox checked={tagIds.includes(tag.id)} onCheckedChange={(on) => onChange(toggleAudienceTag(config, tag.id, on === true))} />
              {tag.name}
            </label>
          ))}
        </fieldset>
      )}
      {type === "custom_field" && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <OptionSelect aria-label={t("field")} value={str(field.fieldId)} placeholder={t("fieldChoose")}
            options={customFields.map((f) => ({ value: f.id, label: f.field_name }))}
            onValueChange={(fieldId) => onChange(setAudienceCustomField(config, { fieldId }))} />
          <OptionSelect aria-label={t("operator")} value={str(field.operator) || "is"}
            options={OPERATORS.map((op) => ({ value: op, label: t(`operators.${op}`) }))}
            onValueChange={(operator) => onChange(setAudienceCustomField(config, { operator: operator as CustomFieldOperator }))} />
          <Input aria-label={t("value")} placeholder={t("value")} value={str(field.value)} className="bg-muted"
            onChange={(e) => onChange(setAudienceCustomField(config, { value: e.target.value }))} />
        </div>
      )}
      {type === "segment" && (
        <div className="max-w-xs">
          <OptionSelect aria-label={t("segment")} value={str(audience?.segmentId)} placeholder={segments.length ? t("segmentChoose") : t("noSegments")}
            options={segments.map((s) => ({ value: s.id, label: s.name }))}
            onValueChange={(segmentId) => onChange(setAudienceSegment(config, segmentId))} />
        </div>
      )}
      <label className="text-muted-foreground flex items-start gap-2 text-xs">
        <Checkbox className="mt-0.5" checked={config.once_per_contact === true} onCheckedChange={(on) => onChange(setOncePerContact(config, on === true))} />
        <span>{t("oncePerContact")}<span className="block text-[11px]">{t("oncePerContactHint")}</span></span>
      </label>
      <p className={note}>{t("cap")}</p>
      {!instagram && <p className={note}>{t("templateNote")}</p>}
      {instagram && instagramScheduled === false && <p className={note} data-testid="schedule-instagram-off">{t("instagramOff")}</p>}
    </div>
  );
}
