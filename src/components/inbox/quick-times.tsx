"use client";

// The quick times of a reminder and of a scheduled message: the four choices, what each means and the tiles that show them.
import { useTranslations } from "next-intl";
import { useFormatter } from "@/lib/format/use-formatter";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { addDays } from "@/lib/analytics/range";
import { dayInZone, toZonedInput, wallTimeToUtc } from "@/lib/time/workspace-time";
import { cn } from "@/lib/utils";

/** A datetime-local value for a date, in the workspace time zone. */
export function toLocalInput(date: Date, timeZone: string): string {
  return toZonedInput(date, timeZone);
}

const PRESETS = ["oneHour", "threeHours", "tomorrow", "nextWeek"] as const;
export type ReminderPreset = (typeof PRESETS)[number];

/** The time a preset means from `now`; "tomorrow morning" and "next week" are 09:00 workspace time. */
export function presetTime(preset: ReminderPreset, timeZone: string, now: Date = new Date()): Date {
  if (preset === "oneHour") return new Date(now.getTime() + 60 * 60_000);
  if (preset === "threeHours") return new Date(now.getTime() + 3 * 60 * 60_000);
  const day = addDays(dayInZone(now, timeZone), preset === "tomorrow" ? 1 : 7);
  // 09:00 exists in every zone's day; the 10:00 fallback is defensive.
  return wallTimeToUtc(day, "09:00", timeZone) ?? wallTimeToUtc(day, "10:00", timeZone) ?? new Date(now.getTime() + 24 * 3_600_000);
}

/** Quick picks as tiles: the name, then the time it means; the one in use is highlighted. `maxDays` leaves out what lies further ahead. */
export function QuickTimes({ label, value, onChange, maxDays = 366 }: { label: string; value: string; onChange: (value: string) => void; maxDays?: number }) {
  const t = useTranslations("Inbox.reminders");
  const format = useFormatter();
  const { timeZone } = useWorkspaceTime();
  const now = new Date();
  return (
    <div role="group" aria-label={label} className="grid grid-cols-2 gap-2">
      {PRESETS.map((p) => {
        const at = presetTime(p, timeZone, now);
        // A minute inside the limit, as the server counts it.
        if (at.getTime() - now.getTime() > maxDays * 86_400_000 - 60_000) return null;
        const on = value === toLocalInput(at, timeZone);
        return (
          <button
            key={p}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(toLocalInput(at, timeZone))}
            className={cn(
              "rounded-xl px-3 py-1.5 text-start ring-1 transition-colors duration-150 outline-none ring-inset focus-visible:ring-2 focus-visible:ring-ring/50",
              on ? "bg-primary/8 ring-primary/40" : "bg-card ring-border hover:bg-muted/60"
            )}
          >
            <span className={cn("block text-[13px] font-semibold", on && "text-primary")}>{t(`presets.${p}`)}</span>
            <span className="text-muted-foreground block text-[11px] tabular-nums">
              {format.dateTime(at, { timeZone, ...(p === "oneHour" || p === "threeHours" ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" }) })}
            </span>
          </button>
        );
      })}
    </div>
  );
}
