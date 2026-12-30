"use client";

/**
 * The Smart delay step (Stage 5), two tabs:
 * - Duration: a number and unit (or the number in a custom field), at most
 *   365 days.
 * - Date: a fixed date and time, or the date in a custom field plus or minus
 *   minutes; a date already past stops the automation there.
 * Optionally only continue within send hours and weekdays, in the step's time
 * zone (the workspace's when unset), or in the contact's own (A06; a fixed
 * date is then stored as wall time without a zone). On Instagram a wait that can pass 23
 * hours shows the 24-hour messaging-window warning: the send after it is
 * re-checked and dropped when the window has closed (5B).
 */

import { useTranslations } from "next-intl";

import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { isValidTimeZone, listTimeZones } from "@/lib/automations/time-of-day";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { fromZonedInput, timeZoneShortLabel, toZonedInput } from "@/lib/time/workspace-time";
import { FLOW_STEP_LIMITS, type SendWindow, type SmartDelayUnit } from "@/lib/flows/types";
import type { BuilderNode } from "../shared";
import { ContactTimeZoneField, NextNodeRow } from "./fields";
import { useCustomFields } from "./use-pickers";
import { DatePicker, TimePicker } from "@/components/ui/date-picker";

type Patch = (patch: Record<string, unknown>) => void;
const label = "mb-1 block text-xs text-muted-foreground";
const help = "mt-1 text-[10px] text-muted-foreground";
const UNITS: SmartDelayUnit[] = ["seconds", "minutes", "hours", "days"];
const UNIT_SECONDS: Record<SmartDelayUnit, number> = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };
const WARN_SECONDS = 23 * 3600;
const NONE = "__none__";

/** Seconds a duration waits, or null when it is read from a field (unknown until the run). */
export function delaySeconds(cfg: Record<string, unknown>): number | null {
  if (cfg.mode === "until_date") return null;
  if (typeof cfg.amount_field_id === "string" && cfg.amount_field_id) return null;
  const amount = typeof cfg.amount === "number" && Number.isFinite(cfg.amount) ? cfg.amount : 0;
  const unit = (UNITS as string[]).includes(cfg.unit as string) ? (cfg.unit as SmartDelayUnit) : "hours";
  return amount * UNIT_SECONDS[unit];
}

/** Whether the duration is within 365 days (and not negative). */
export function delayWithinLimit(cfg: Record<string, unknown>): boolean {
  const seconds = delaySeconds(cfg);
  return seconds === null || (seconds >= 0 && seconds <= FLOW_STEP_LIMITS.smartDelayMaxDays * 86400);
}

/**
 * Whether the wait can pass 23 hours, so a send after it may find the
 * messaging window closed (Instagram sends nothing, WhatsApp only a template): a long duration, a field-driven one, any date,
 * or a send window that can hold the run over.
 */
export function mayOutlastWindow(cfg: Record<string, unknown>): boolean {
  const seconds = delaySeconds(cfg);
  return seconds === null || seconds > WARN_SECONDS || !!cfg.send_window;
}

const readWindow = (value: unknown): SendWindow | null => {
  const w = value as SendWindow | null;
  return w && typeof w === "object" && typeof w.from === "string" && typeof w.to === "string" && Array.isArray(w.weekdays) ? w : null;
};

const WALL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

/** `datetime-local` value (wall time in `timeZone`) for an ISO date, and back. A date stored without a zone is wall time already. */
export function toLocalInput(iso: unknown, timeZone: string): string {
  if (typeof iso !== "string" || !iso) return "";
  if (WALL_TIME.test(iso)) return iso.slice(0, 16);
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return toZonedInput(d, timeZone);
}
export function fromLocalInput(value: string, timeZone: string): string | undefined {
  if (!value) return undefined;
  return fromZonedInput(value, timeZone)?.toISOString();
}

/** The step after its "contact's own time zone" tick: a fixed date keeps its wall time, stored without a zone while the tick is on. */
export function contactZonePatch(cfg: Record<string, unknown>, on: boolean, timeZone: string): Record<string, unknown> {
  const wall = toLocalInput(cfg.date, timeZone);
  return { contact_timezone: on ? true : undefined, ...(wall ? { date: on ? wall : fromLocalInput(wall, timeZone) ?? wall } : {}) };
}

export function SmartDelayForm({ node, allNodes, onUpdateConfig, instagram, messenger = false, whatsapp = false }: {
  node: BuilderNode;
  allNodes: BuilderNode[];
  onUpdateConfig: Patch;
  instagram: boolean;
  messenger?: boolean;
  /** A WhatsApp flow: a send after a long wait needs an approved template. */
  whatsapp?: boolean;
}) {
  const t = useTranslations("Flows.nodes.smartDelay");
  const tf = useTranslations("Flows.builder.form");
  const fields = useCustomFields();
  const tZone = useTranslations("TimeZonePicker");
  const { timeZone: workspaceZone } = useWorkspaceTime();
  const cfg = node.config;
  // The fixed date is wall time in the step's zone, else the workspace's (as the engine reads it).
  const dateZone = isValidTimeZone(cfg.timezone) ? cfg.timezone : workspaceZone;
  const contactZone = cfg.contact_timezone === true;
  const mode = cfg.mode === "until_date" ? "until_date" : "duration";
  const unit = (UNITS as string[]).includes(cfg.unit as string) ? (cfg.unit as SmartDelayUnit) : "hours";
  const amountField = typeof cfg.amount_field_id === "string" ? cfg.amount_field_id : "";
  const dateField = typeof cfg.date_field_id === "string" ? cfg.date_field_id : "";
  const sendWindow = readWindow(cfg.send_window);
  const id = (s: string) => `delay-${node.node_key}-${s}`;
  // Selects show names, never the raw "__none__" or a field id.
  // A picked field whose name hasn't loaded yet shows "…", never a wrong "none".
  const fieldName = (v: string, none: string) => (v === NONE ? none : fields.find((f) => f.id === v)?.field_name ?? "…");
  const tab = (value: "duration" | "until_date", text: string) => (
    <button type="button" role="tab" aria-selected={mode === value} onClick={() => onUpdateConfig(value === "duration"
      ? { mode: value, date: undefined, date_field_id: undefined, offset_minutes: undefined, amount: typeof cfg.amount === "number" ? cfg.amount : 1, unit }
      : { mode: value, amount: undefined, unit: undefined, amount_field_id: undefined })}
      className={`flex-1 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${mode === value ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}>
      {text}
    </button>
  );
  return (
    <>
      <p className="text-xs font-medium text-foreground">{t("title")}</p>
      <div role="tablist" className="flex gap-0.5 rounded-full bg-muted p-0.5">
        {tab("duration", t("duration"))}
        {tab("until_date", t("untilDate"))}
      </div>

      {mode === "duration" ? (
        <div className="space-y-2">
          <label htmlFor={id("amount")} className={label}>{t("waitFor")}</label>
          <div className="flex gap-2">
            <Input id={id("amount")} type="number" inputMode="numeric" min={0} disabled={!!amountField}
              value={typeof cfg.amount === "number" ? String(cfg.amount) : ""} className="bg-muted"
              onChange={(e) => onUpdateConfig({ amount: e.target.value === "" ? undefined : Math.max(0, Math.trunc(Number(e.target.value))) })} />
            <Select value={unit} onValueChange={(u) => onUpdateConfig({ unit: u })}>
              <SelectTrigger className="w-32 bg-muted" aria-label={tf("delayUnit")}><SelectValue>{(v: string) => tf(`unit_${v}`)}</SelectValue></SelectTrigger>
              <SelectContent>{UNITS.map((u) => <SelectItem key={u} value={u}>{tf(`unit_${u}`)}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div>
            <label htmlFor={id("amount-field")} className={label}>{t("fromField")}</label>
            <Select value={amountField || NONE} onValueChange={(v) => onUpdateConfig({ amount_field_id: v === NONE ? undefined : v })}>
              <SelectTrigger id={id("amount-field")} className="bg-muted"><SelectValue>{(v: string) => fieldName(v, tf("none"))}</SelectValue></SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>{tf("none")}</SelectItem>
                {fields.map((f) => <SelectItem key={f.id} value={f.id}>{f.field_name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {!delayWithinLimit(cfg) && <p className="text-[10px] text-amber-700 dark:text-amber-400">{t("max")}</p>}
        </div>
      ) : (
        <div className="space-y-2">
          <div>
            <label htmlFor={id("date-field")} className={label}>{t("dynamicDate")}</label>
            <Select value={dateField || NONE} onValueChange={(v) => onUpdateConfig(v === NONE ? { date_field_id: undefined } : { date_field_id: v, date: undefined })}>
              <SelectTrigger id={id("date-field")} className="bg-muted"><SelectValue>{(v: string) => fieldName(v, t("specificDate"))}</SelectValue></SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>{t("specificDate")}</SelectItem>
                {fields.map((f) => <SelectItem key={f.id} value={f.id}>{f.field_name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {dateField ? (
            <div>
              <label htmlFor={id("offset")} className={label}>{t("offset")}</label>
              <Input id={id("offset")} type="number" inputMode="numeric" value={typeof cfg.offset_minutes === "number" ? String(cfg.offset_minutes) : ""}
                onChange={(e) => onUpdateConfig({ offset_minutes: e.target.value === "" ? undefined : Math.trunc(Number(e.target.value)) })} className="bg-muted" />
            </div>
          ) : (
            <div>
              <label htmlFor={id("date")} className={label}>{t("specificDate")}</label>
              <DatePicker id={id("date")} time label={t("specificDate")} value={toLocalInput(cfg.date, dateZone)} onChange={(v) => onUpdateConfig({ date: contactZone ? v || undefined : fromLocalInput(v, dateZone) })} variant="field" />
              {!contactZone && <p className={help}>{isValidTimeZone(cfg.timezone) ? dateZone : tZone("inZone", { zone: timeZoneShortLabel(dateZone) })}</p>}
            </div>
          )}
          <p className={help}>{t("pastDate")}</p>
        </div>
      )}

      <div className="space-y-2 rounded-xl border border-border/70 p-3">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={id("window")} className="text-xs text-foreground">{t("sendWindow")}</label>
          <Switch id={id("window")} checked={!!sendWindow}
            onCheckedChange={(on) => onUpdateConfig({ send_window: on ? { from: "09:00", to: "18:00", weekdays: [1, 2, 3, 4, 5] } : undefined })} />
        </div>
        {sendWindow && (
          <>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor={id("from")} className={label}>{t("from")}</label>
                <TimePicker id={id("from")} label={t("from")} value={sendWindow.from} onChange={(v) => onUpdateConfig({ send_window: { ...sendWindow, from: v } })} variant="field" />
              </div>
              <div>
                <label htmlFor={id("to")} className={label}>{t("to")}</label>
                <TimePicker id={id("to")} label={t("to")} value={sendWindow.to} onChange={(v) => onUpdateConfig({ send_window: { ...sendWindow, to: v } })} variant="field" />
              </div>
            </div>
            <fieldset>
              <legend className={label}>{t("weekdays")}</legend>
              <div className="flex flex-wrap gap-1.5">
                {[1, 2, 3, 4, 5, 6, 0].map((day) => {
                  const on = sendWindow.weekdays.includes(day);
                  const name = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 7 + day)));
                  return (
                    <button key={day} type="button" aria-pressed={on}
                      onClick={() => onUpdateConfig({ send_window: { ...sendWindow, weekdays: on ? sendWindow.weekdays.filter((d) => d !== day) : [...sendWindow.weekdays, day].sort() } })}
                      className={`rounded-md border px-2 py-1 text-[11px] ${on ? "border-primary bg-primary-soft text-primary" : "border-border text-muted-foreground"}`}>
                      {name}
                    </button>
                  );
                })}
              </div>
            </fieldset>
            <div>
              <label htmlFor={id("tz")} className={label}>{t("timezone")}</label>
              <Select value={typeof cfg.timezone === "string" && cfg.timezone ? cfg.timezone : NONE} onValueChange={(v) => onUpdateConfig({ timezone: v === NONE ? undefined : v })}>
                <SelectTrigger id={id("tz")} className="bg-muted"><SelectValue>{(v: string) => (v === NONE ? tf("none") : v)}</SelectValue></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>{tf("none")}</SelectItem>
                  {listTimeZones(typeof cfg.timezone === "string" ? cfg.timezone : undefined).map((zone) => <SelectItem key={zone} value={zone}>{zone}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </>
        )}
      </div>

      {(contactZone || mode === "until_date" || !!sendWindow) && (
        <ContactTimeZoneField node={node} onChange={(on) => onUpdateConfig(contactZonePatch(cfg, on, dateZone))} />
      )}

      {(instagram || messenger) && mayOutlastWindow(cfg) && (
        <p role="note" className="rounded-xl bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">{t(messenger ? "messengerWarning" : "instagramWarning")}</p>
      )}
      {whatsapp && mayOutlastWindow(cfg) && (
        <p role="note" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-700 dark:text-amber-300">{t("whatsappWarning")}</p>
      )}
      <NextNodeRow value={typeof cfg.next_node_key === "string" ? cfg.next_node_key : ""} allNodes={allNodes} currentKey={node.node_key}
        onChange={(v) => onUpdateConfig({ next_node_key: v })} label={tf("thenAdvanceTo")} />
    </>
  );
}
