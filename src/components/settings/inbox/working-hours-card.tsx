"use client";

/**
 * Settings → Inbox: the workspace's working hours and time zone, the away
 * message sent once per off-hours stretch to a customer who writes while
 * closed, auto-resolve for idle conversations and the first-reply target
 * (SLA). Every member can read it; only admins and owners can save
 * (PUT /api/inbox/settings). v3.0-c, while WORKING_HOURS_V2_ENABLED is on: whether
 * the away text goes to the customer or into a private note.
 */

import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { authFetch } from "@/lib/auth/client";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import type { WorkspaceInboxSettings } from "@/lib/inbox/inbox-settings";
import { AUTO_RESOLVE_MINUTES } from "@/lib/inbox/close-reasons-contract";
import { DEFAULT_INBOX_BEHAVIOUR, INBOX_BEHAVIOUR_KEYS, OWN_CARD_INBOX_KEYS } from "@/types";
import {
  AWAY_REPLY_MODES,
  DEFAULT_INBOX_SETTINGS,
  MAX_RANGES_PER_DAY,
  WEEKDAYS,
  type AwayReplyMode,
  type TimeRange,
  type Weekday,
} from "@/lib/inbox/working-hours";
import { useSettingsDraft } from "../settings-draft";
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from "../settings-row";
import { PageLoading } from "@/components/ui/page-loading";
import { TimeZonePicker } from "../time-zone-picker";
import { TimePicker } from "@/components/ui/date-picker";

const MAX_AWAY = 1024;
const DEFAULT_RANGE: TimeRange = { start: "09:00", end: "18:00" };

/** "" for off; otherwise the whole number typed. */
const toLimit = (value: string): number | null => (value.trim() === "" ? null : Number(value));
const fromLimit = (value: number | null): string => (value === null ? "" : String(value));

type WorkingHoursBody = Omit<WorkspaceInboxSettings, (typeof INBOX_BEHAVIOUR_KEYS)[number] | (typeof OWN_CARD_INBOX_KEYS)[number]>;

/**
 * The settings this card saves. The Stage 5 pause, assignment and visibility
 * settings, the closing reason mode and the quiet Instagram messages belong to
 * their own cards; leaving them out of this PUT keeps the
 * stored values, so saving working hours never reverts a change made in
 * another card after this one loaded.
 */
export function workingHoursBody(settings: WorkspaceInboxSettings): WorkingHoursBody {
  const body: Partial<WorkspaceInboxSettings> = { ...settings };
  for (const key of [...INBOX_BEHAVIOUR_KEYS, ...OWN_CARD_INBOX_KEYS]) delete body[key];
  return body as WorkingHoursBody;
}

/** A04 (203): the units the closing time is typed in, in minutes. */
const TIME_UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
type TimeUnit = keyof typeof TIME_UNITS;
export interface CloseTime { count: string; unit: TimeUnit }

/** The stored closing time in the largest unit that fits it exactly; the hours count while no minutes are stored. */
export function closeTimeOf(settings: Pick<WorkspaceInboxSettings, "auto_resolve_after_minutes" | "auto_resolve_after_hours">): CloseTime {
  const minutes = settings.auto_resolve_after_minutes ?? (settings.auto_resolve_after_hours ?? 0) * 60;
  if (!minutes) return { count: "", unit: "hours" };
  const unit = minutes % 1440 === 0 ? "days" : minutes % 60 === 0 ? "hours" : "minutes";
  return { count: String(minutes / TIME_UNITS[unit]), unit };
}

/** The minutes typed; null = off, undefined = outside 10 minutes to 30 days. */
export function closeTimeMinutes({ count, unit }: CloseTime): number | null | undefined {
  if (!count.trim()) return null;
  const minutes = Number(count) * TIME_UNITS[unit];
  return Number.isInteger(minutes) && minutes >= AUTO_RESOLVE_MINUTES.min && minutes <= AUTO_RESOLVE_MINUTES.max ? minutes : undefined;
}

/** The two closing fields to send: as stored while the time is the same, both empty for off. */
export function closeTimeBody(stored: WorkspaceInboxSettings, time: CloseTime): Pick<WorkspaceInboxSettings, "auto_resolve_after_minutes" | "auto_resolve_after_hours"> {
  const minutes = closeTimeMinutes(time) ?? null;
  if (minutes === closeTimeMinutes(closeTimeOf(stored)))
    return { auto_resolve_after_minutes: stored.auto_resolve_after_minutes, auto_resolve_after_hours: stored.auto_resolve_after_hours };
  return { auto_resolve_after_minutes: minutes, auto_resolve_after_hours: minutes === null ? null : Math.ceil(minutes / 60) };
}

export function WorkingHoursCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Settings.workingHours");
  const tDay = useTranslations("Weekdays");
  const tClose = useTranslations("inboxSettings.closeTime");
  const [settings, setSettings] = useState<WorkspaceInboxSettings>({ ...DEFAULT_INBOX_SETTINGS, instagram_away_message_enabled: false, away_reply_mode: "customer", ...DEFAULT_INBOX_BEHAVIOUR });
  const [awayModeAvailable, setAwayModeAvailable] = useState(false);
  // The Instagram away switch shows only when the workspace uses Instagram (or it is already on).
  const [stored, setStored] = useState<WorkspaceInboxSettings | null>(null);
  const { data: channels } = useWorkspaceChannels();
  const showInstagram = Boolean(channels?.channels.instagram.enabled) || settings.instagram_away_message_enabled;
  // v2.3-g: the away message has no Messenger switch; it goes out there as soon as anything may answer Messenger by itself.
  const onMessenger = channels?.messenger?.automation === true && channels.messenger.available;
  const hasAwayText = Boolean(settings.away_message?.trim());
  const [autoResolve, setAutoResolve] = useState("");
  // A04 (INBOX_CLOSE_TOOLS_ENABLED): the closing time in minutes, hours or days; null = whole hours only, as before.
  const [closeTime, setCloseTime] = useState<CloseTime | null>(null);
  const [sla, setSla] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  // The day whose hours editor is open under its row (one at a time).
  const [openDay, setOpenDay] = useState<Weekday | null>(null);
  const { setTimeZone: followTimeZone } = useWorkspaceTime();
  const editable = canEdit && !loadFailed && !saving;

  useEffect(() => {
    let live = true;
    authFetch("/api/inbox/settings", { cache: "no-store" })
      .then((r) => { if (!r.ok) throw new Error(); return r.json(); })
      .then((json: { settings: WorkspaceInboxSettings; working_hours_v2_available?: boolean; close_tools_available?: boolean }) => {
        if (!live) return;
        setStored(json.settings);
        setSettings(json.settings);
        if (json.close_tools_available === true) setCloseTime(closeTimeOf(json.settings));
        setAwayModeAvailable(json.working_hours_v2_available === true);
        setAutoResolve(fromLimit(json.settings.auto_resolve_after_hours));
        setSla(fromLimit(json.settings.sla_first_response_minutes));
      })
      .catch(() => { if (live) setLoadFailed(true); })
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, []);

  const setDay = (day: Weekday, ranges: TimeRange[]) =>
    setSettings((s) => ({ ...s, working_hours: { ...s.working_hours, [day]: ranges } }));

  const closeMinutes = closeTime ? closeTimeMinutes(closeTime) : null;
  const save = async () => {
    if (closeMinutes === undefined) {
      toast.error(tClose("invalid"));
      return;
    }
    setSaving(true);
    try {
      const res = await authFetch("/api/inbox/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...workingHoursBody(settings),
          working_hours: Object.fromEntries(WEEKDAYS.map((d) => [d, settings.working_hours[d] ?? []])),
          ...(closeTime && stored ? closeTimeBody(stored, closeTime) : { auto_resolve_after_hours: toLimit(autoResolve) }),
          sla_first_response_minutes: toLimit(sla),
          // Clearing the away text turns the Instagram switch off with it (it has nothing to send).
          instagram_away_message_enabled: hasAwayText && settings.instagram_away_message_enabled,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : t("saveFailed"));
      setStored(json.settings);
      setSettings(json.settings);
      if (closeTime) setCloseTime(closeTimeOf(json.settings));
      followTimeZone(json.settings.timezone);
      setAutoResolve(fromLimit(json.settings.auto_resolve_after_hours));
      setSla(fromLimit(json.settings.sla_first_response_minutes));
      toast.success(t("saved"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  // Saved from the page's Save bar: the hours, the away message and the two limits are one record.
  useSettingsDraft("inbox:hours", {
    dirty: canEdit && stored !== null && (JSON.stringify(settings) !== JSON.stringify(stored)
      || (closeTime !== null && closeMinutes !== closeTimeMinutes(closeTimeOf(stored)))
      || autoResolve !== fromLimit(stored.auto_resolve_after_hours) || sla !== fromLimit(stored.sla_first_response_minutes)),
    saving,
    save,
    discard: () => {
      if (!stored) return;
      setSettings(stored);
      if (closeTime) setCloseTime(closeTimeOf(stored));
      setAutoResolve(fromLimit(stored.auto_resolve_after_hours));
      setSla(fromLimit(stored.sla_first_response_minutes));
    },
  });

  if (loading || loadFailed)
    return (
      <SettingsGroup>
        {loading ? (
          <SettingsBlock><PageLoading rows={3} /></SettingsBlock>
        ) : (
          <SettingsBlock><p className="text-xs text-destructive" role="alert">{t("loadFailed")}</p></SettingsBlock>
        )}
      </SettingsGroup>
    );

  return (
    <div className="space-y-8" data-testid="working-hours">
      <SettingsGroup footer={t("hoursHint")}>
        <SettingsRow label={t("timezone")} htmlFor="inbox-timezone">
          {/* The workspace time zone (one value, also in Settings > Workspace). */}
          <TimeZonePicker
            id="inbox-timezone"
            value={settings.timezone}
            disabled={!editable}
            onChange={(timezone) => setSettings({ ...settings, timezone })}
          />
        </SettingsRow>
        {WEEKDAYS.map((day) => {
          const ranges = settings.working_hours[day] ?? [];
          const isOpen = canEdit && openDay === day;
          const editorId = `working-hours-${day}`;
          // One line per day: "09:30–13:00, 14:00–18:30", or Closed.
          const summary = ranges.length === 0 ? t("closed") : ranges.map((r) => `${r.start}–${r.end}`).join(", ");
          return (
            <div key={day} className={`${SETTINGS_ROW_HAIRLINE} @container`}>
            <div className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2">
              <label className="flex min-h-9 w-36 shrink-0 items-center gap-2 text-sm text-foreground">
                <Switch
                  checked={ranges.length > 0}
                  disabled={!editable}
                  onCheckedChange={(open) => setDay(day, open ? [DEFAULT_RANGE] : [])}
                  aria-label={t("openOn", { day: tDay(day) })}
                />
                {tDay(day)}
              </label>
              <p className="min-w-0 flex-1 text-end text-sm text-muted-foreground tabular-nums">{summary}</p>
              {canEdit && (
                <div className="shrink-0">
                  <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8"
                    aria-expanded={isOpen} aria-controls={editorId} disabled={!editable}
                    aria-label={isOpen ? undefined : t("editDay", { day: tDay(day) })}
                    onClick={() => setOpenDay(isOpen ? null : day)}>
                    {isOpen ? t("done") : t("edit")}
                  </Button>
                </div>
              )}
            </div>
            {isOpen && (
            <div id={editorId} className="px-4 pb-3">
              <div className="flex min-w-0 flex-col gap-1.5 sm:items-end">
                {ranges.map((range, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2">
                    <TimePicker label={t("opensAt", { day: tDay(day) })} value={range.start} onChange={(v) => setDay(day, ranges.map((r, j) => (j === i ? { ...r, start: v } : r)))} disabled={!editable} className="min-w-0 flex-1 sm:w-32 sm:flex-none" />
                    <span className="text-xs text-muted-foreground">{t("to")}</span>
                    <TimePicker label={t("closesAt", { day: tDay(day) })} value={range.end === "24:00" ? "23:59" : range.end} onChange={(v) => setDay(day, ranges.map((r, j) => (j === i ? { ...r, end: v === "23:59" ? "24:00" : v } : r)))} disabled={!editable} className="min-w-0 flex-1 sm:w-32 sm:flex-none" />
                    {editable && (
                      <Button type="button" variant="ghost" size="icon" className="size-11 text-destructive sm:size-9" aria-label={t("removeRange")}
                        onClick={() => setDay(day, ranges.filter((_, j) => j !== i))}>
                        <Trash2 className="size-3.5" />
                      </Button>
                    )}
                  </div>
                ))}
                {editable && ranges.length < MAX_RANGES_PER_DAY && (ranges.length === 0 || ranges[ranges.length - 1].end < "23:59") && (
                  <Button type="button" variant="ghost" size="sm" className="min-h-11 text-primary sm:min-h-8"
                    onClick={() => setDay(day, ranges.length === 0 ? [DEFAULT_RANGE] : [...ranges, { start: ranges[ranges.length - 1].end, end: "24:00" }])}>
                    <Plus className="size-3.5" /> {t("addRange")}
                  </Button>
                )}
              </div>
            </div>
            )}
            </div>
          );
        })}
      </SettingsGroup>

      <SettingsGroup id="away-message">
        <SettingsSwitchRow
          title={t("awayTitle")}
          description={`${t("awayDescription")}${onMessenger ? ` ${t("awayMessenger")}` : ""}`}
          control={
            <Switch
              checked={settings.away_message_enabled}
              disabled={!editable}
              onCheckedChange={(on) => setSettings({ ...settings, away_message_enabled: on })}
              aria-label={t("awayTitle")}
            />
          }
        />
        <div className={`${SETTINGS_ROW_HAIRLINE} px-4 py-3`}>
          <Textarea
            aria-label={t("awayText")}
            placeholder={t("awayPlaceholder")}
            value={settings.away_message ?? ""}
            maxLength={MAX_AWAY}
            rows={3}
            disabled={!editable}
            onChange={(e) => setSettings({ ...settings, away_message: e.target.value })}
            className="bg-muted"
          />
        </div>
        {showInstagram && (
          <SettingsSwitchRow
            title={t("instagramAway.label")}
            description={hasAwayText ? t("instagramAway.help") : t("instagramAway.needsMessage")}
            control={
              <Switch
                checked={settings.instagram_away_message_enabled}
                disabled={!editable || (!settings.instagram_away_message_enabled && !hasAwayText)}
                onCheckedChange={(on) => setSettings({ ...settings, instagram_away_message_enabled: on })}
                aria-label={t("instagramAway.label")}
              />
            }
          />
        )}
        {awayModeAvailable && (
          <AwayModeRows value={settings.away_reply_mode} disabled={!editable} messenger={onMessenger}
            onChange={(away_reply_mode) => setSettings({ ...settings, away_reply_mode })} />
        )}
      </SettingsGroup>

      <SettingsGroup footer={canEdit ? undefined : t("adminsOnly")}>
        <SettingsRow label={t("slaLabel")} htmlFor="inbox-sla" hint={t("slaHint")}>
          <Input id="inbox-sla" type="number" inputMode="numeric" min={1} max={10080} step={1}
            placeholder={t("off")} value={sla} disabled={!editable}
            onChange={(e) => setSla(e.target.value)} className="bg-muted" />
        </SettingsRow>
        {closeTime ? (
          <SettingsRow label={tClose("label")} htmlFor="inbox-auto-resolve" hint={tClose("hint")}
            error={closeMinutes === undefined ? tClose("invalid") : null} errorId="inbox-auto-resolve-error">
            <CloseTimeField value={closeTime} invalid={closeMinutes === undefined} disabled={!editable} onChange={setCloseTime} />
          </SettingsRow>
        ) : (
          <SettingsRow label={t("autoResolveLabel")} htmlFor="inbox-auto-resolve" hint={t("autoResolveHint")}>
            <Input id="inbox-auto-resolve" type="number" inputMode="numeric" min={1} max={720} step={1}
              placeholder={t("off")} value={autoResolve} disabled={!editable}
              onChange={(e) => setAutoResolve(e.target.value)} className="bg-muted" />
          </SettingsRow>
        )}
      </SettingsGroup>
    </div>
  );
}

/** A04 (203): a number and its unit; empty is off. SettingsRow gives the hint's id. */
export function CloseTimeField({ value, invalid, disabled, onChange, "aria-describedby": hintId }: {
  value: CloseTime; invalid: boolean; disabled: boolean; onChange: (value: CloseTime) => void; "aria-describedby"?: string;
}) {
  const t = useTranslations("inboxSettings.closeTime");
  return (
    <div className="flex gap-2">
      <Input id="inbox-auto-resolve" type="number" inputMode="numeric" min={1} step={1} placeholder={t("off")} value={value.count}
        disabled={disabled} aria-invalid={invalid} aria-describedby={[hintId, invalid ? "inbox-auto-resolve-error" : ""].filter(Boolean).join(" ") || undefined}
        onChange={(e) => onChange({ ...value, count: e.target.value })} className="min-w-0 flex-1 bg-muted" />
      <OptionSelect fit aria-label={t("unit")} value={value.unit} disabled={disabled}
        onValueChange={(unit) => onChange({ ...value, unit: unit as TimeUnit })}
        options={(Object.keys(TIME_UNITS) as TimeUnit[]).map((unit) => ({ value: unit, label: t(unit) }))} />
    </div>
  );
}

/** v3.0-c: who gets the away text while closed. `messenger`: the away message goes to Messenger chats too (v2.3-g). */
export function AwayModeRows({ value, disabled, messenger = false, onChange }: { value: AwayReplyMode; disabled: boolean; messenger?: boolean; onChange: (mode: AwayReplyMode) => void }) {
  const t = useTranslations("Settings.workingHours");
  return (
    <div className={SETTINGS_ROW_HAIRLINE}>
      <div className="px-4 pt-3">
        <p className="text-sm font-medium text-foreground">{t("awayMode")}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{t("awayModeHint")}{messenger && ` ${t("awayMessenger")}`}</p>
      </div>
      <RadioGroup className="gap-0" value={value} disabled={disabled} aria-label={t("awayMode")}
        onValueChange={(mode) => onChange(mode as AwayReplyMode)}>
        {AWAY_REPLY_MODES.map((mode) => (
          <Label key={mode} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 cursor-pointer items-center gap-3 px-4 py-3 text-sm font-normal has-disabled:cursor-default`}>
            <span className="min-w-0 flex-1">{t(mode === "note" ? "awayModeNote" : "awayModeCustomer")}</span>
            <RadioGroupItem value={mode} />
          </Label>
        ))}
      </RadioGroup>
    </div>
  );
}
