"use client";

import { useCallback, useEffect, useState } from "react";
import { BellRing, CalendarClock, CalendarDays, Clock, Loader2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useFormatter } from "@/lib/format/use-formatter";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth/client";
import { cn } from "@/lib/utils";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { addDays } from "@/lib/analytics/range";
import { dayInZone, fromZonedInput, toZonedInput, wallTimeToUtc } from "@/lib/time/workspace-time";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { PanelIcon } from "./panel-icon";
import { TimeWheels } from "./time-wheels";
import { MonthCalendar } from "./month-calendar";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  CONVERSATION_REMINDER_LIMITS,
  SCHEDULED_REPLY_LIMITS,
  type Channel,
  type ConversationReminder,
  type ConversationReminderKind,
  type ScheduledReply,
} from "@/types";
import { DatePicker } from "@/components/ui/date-picker";

/** Fired when the member's snoozes change, so the inbox list can hide or show the conversation. */
export const SNOOZES_CHANGED_EVENT = "inbox:snoozes-changed";

/** A datetime-local value for a date, in the workspace time zone. */
export function toLocalInput(date: Date, timeZone: string): string {
  return toZonedInput(date, timeZone);
}

export type ReminderPreset = "oneHour" | "threeHours" | "tomorrow" | "nextWeek";

/** The time a preset means from `now`; "tomorrow morning" and "next week" are 09:00 workspace time. */
export function presetTime(preset: ReminderPreset, timeZone: string, now: Date = new Date()): Date {
  if (preset === "oneHour") return new Date(now.getTime() + 60 * 60_000);
  if (preset === "threeHours") return new Date(now.getTime() + 3 * 60 * 60_000);
  const day = addDays(dayInZone(now, timeZone), preset === "tomorrow" ? 1 : 7);
  // 09:00 exists in every zone's day; the 10:00 fallback is defensive.
  return wallTimeToUtc(day, "09:00", timeZone) ?? wallTimeToUtc(day, "10:00", timeZone) ?? new Date(now.getTime() + 24 * 3_600_000);
}

/** A server error code as the key under Inbox.reminders.errors / Inbox.scheduled.errors. */
export function errorKey(code: unknown, known: readonly string[]): string {
  return typeof code === "string" && known.includes(code) ? code : "failed";
}
const REMINDER_ERRORS = ["past", "tooFar", "notFound", "forbidden"] as const;
const SCHEDULED_ERRORS = [
  "past", "tooFarWhatsapp", "tooFarInstagram", "windowClosed", "humanAgentOff", "empty",
  "tooLongInstagram", "tooLong", "notFound", "notPending", "forbidden", "demo_workspace",
] as const;

interface FollowUpsOptions {
  conversationId: string;
  channel: Channel;
  /** The composer's current text: what the schedule window starts with, to keep or change there. */
  draftText: string;
  /** A viewer can read what is queued but create nothing. */
  readOnly: boolean;
  /** No window to send in now (the composer is disabled): scheduling waits for a customer message. */
  scheduleDisabled: boolean;
  /** The reply was stored as scheduled: the composer clears its text. */
  onScheduled: () => void;
  /** The thread shows reminders in its own banner (ReminderBanner); the list then shows scheduled replies only. */
  hideReminders?: boolean;
  /** No Schedule send item (website chat, v1.2-w3: scheduled replies are not supported there). */
  scheduleHidden?: boolean;
}

/**
 * Reminders, snooze and scheduled replies for one conversation, in three
 * parts the composer places itself: `menuItems` (its "+" menu's Schedule send,
 * and Remind me unless the thread banner has reminders),
 * `list` (what is queued, above the text box; null when nothing is) and
 * `dialogs` (always rendered). The server decides everything (role, channel,
 * window); this only collects the time and shows what is queued.
 */
export function useFollowUps({ conversationId, channel, draftText, readOnly, scheduleDisabled, onScheduled, hideReminders = false,
  scheduleHidden = false }: FollowUpsOptions) {
  const t = useTranslations("Inbox.reminders");
  const ts = useTranslations("Inbox.scheduled");
  const tZone = useTranslations("TimeZonePicker");
  const { timeZone, zoneShort } = useWorkspaceTime();
  const format = useFormatter();
  const [reminders, setReminders] = useState<ConversationReminder[]>([]);
  const [scheduled, setScheduled] = useState<ScheduledReply[]>([]);
  const [reminderOpen, setReminderOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [when, setWhen] = useState("");
  /** The reply being scheduled: the composer's text to start with, or written in the window. */
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  // The composer stays mounted when another chat is opened: its windows close, so a reply written for one is never saved to the next.
  const [openFor, setOpenFor] = useState(conversationId);
  if (openFor !== conversationId) {
    setOpenFor(conversationId);
    setScheduleOpen(false);
    setReminderOpen(false);
    setMessage("");
  }

  const when_ = useCallback(
    (iso: string) => format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" }),
    [format],
  );

  const load = useCallback(async () => {
    try {
      const [r, s] = await Promise.all([
        authFetch(`/api/inbox/reminders?conversation_id=${conversationId}`),
        authFetch(`/api/inbox/scheduled-replies?conversation_id=${conversationId}`),
      ]);
      if (r.ok) setReminders(((await r.json()) as { reminders: ConversationReminder[] }).reminders);
      if (s.ok) setScheduled(((await s.json()) as { scheduled_replies: ScheduledReply[] }).scheduled_replies);
    } catch {
      // An extra: a failed read shows nothing rather than an error over the thread.
    }
  }, [conversationId]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 60_000);
    // A reminder set from the thread header shows here straight away.
    const onChange = () => void load();
    window.addEventListener(SNOOZES_CHANGED_EVENT, onChange);
    return () => {
      clearInterval(timer);
      window.removeEventListener(SNOOZES_CHANGED_EVENT, onChange);
    };
  }, [load]);

  const send = async (url: string, method: "POST" | "PATCH", body: unknown, errors: readonly string[], scope: "reminders" | "scheduled") => {
    setBusy(true);
    try {
      const res = await authFetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (res.ok) return true;
      const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
      const key = errorKey(data?.error, errors);
      toast.error(scope === "reminders" ? t(`errors.${key}` as never) : ts(`errors.${key}` as never));
      return false;
    } catch {
      toast.error(scope === "reminders" ? t("errors.failed") : ts("errors.failed"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveSchedule = async () => {
    const at = fromZonedInput(when, timeZone);
    if (!at) return;
    const ok = await send("/api/inbox/scheduled-replies", "POST", {
      conversation_id: conversationId, content: message, send_at: at.toISOString(),
    }, SCHEDULED_ERRORS, "scheduled");
    if (!ok) return;
    setScheduleOpen(false);
    onScheduled();
    await load();
  };

  const patchReminder = async (id: string, body: unknown) => {
    if (await send(`/api/inbox/reminders/${id}`, "PATCH", body, REMINDER_ERRORS, "reminders")) {
      await load();
      window.dispatchEvent(new Event(SNOOZES_CHANGED_EVENT));
    }
  };
  const patchScheduled = async (id: string, body: unknown) => {
    if (await send(`/api/inbox/scheduled-replies/${id}`, "PATCH", body, SCHEDULED_ERRORS, "scheduled")) await load();
  };

  const openSchedule = () => { setMessage(draftText); setWhen(toLocalInput(presetTime("oneHour", timeZone), timeZone)); setScheduleOpen(true); };

  const visibleReminders = hideReminders ? [] : reminders.filter((r) => r.status === "pending" || r.status === "fired");
  const hasItems = visibleReminders.length > 0 || scheduled.length > 0;

  const menuItems = (
    <>
      {!hideReminders && (
        <DropdownMenuItem disabled={readOnly} onClick={() => setReminderOpen(true)} data-follow-up-remind>
          <PanelIcon icon={BellRing} tone="amber" className="size-6 rounded-md" />
          {t("add")}
        </DropdownMenuItem>
      )}
      {!scheduleHidden && (
        <DropdownMenuItem disabled={readOnly || scheduleDisabled} onClick={openSchedule} data-follow-up-schedule>
          <PanelIcon icon={CalendarClock} tone="slate" className="size-6 rounded-md" />
          {ts("schedule")}
        </DropdownMenuItem>
      )}
    </>
  );

  const list = hasItems ? (
    <ul className="mb-1.5 space-y-1" data-follow-up-list>
      {visibleReminders.map((r) => (
        <li key={r.id} className="bg-muted/50 flex items-center gap-2 rounded-md px-2 py-1 text-xs">
          <Clock className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">
            {r.status === "fired"
              ? t("due")
              : r.kind === "snooze"
                ? t("snoozedUntil", { when: when_(r.remind_at) })
                : t("reminderAt", { when: when_(r.remind_at) })}
            {r.note ? ` · ${r.note}` : ""}
          </span>
          <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs"
            onClick={() => void patchReminder(r.id, { status: r.status === "fired" ? "dismissed" : "cancelled" })}>
            {r.status === "fired" ? t("dismiss") : r.kind === "snooze" ? t("wake") : t("cancel")}
          </Button>
        </li>
      ))}
      {scheduled.map((s) => (
        <li key={s.id} className="bg-muted/50 rounded-md px-2 py-1 text-xs">
          <div className="flex items-center gap-2">
            <CalendarClock className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">
              {ts(`status.${s.status}` as never)} · {when_(s.send_at)} · {s.content}
            </span>
            {s.status === "pending" && (
              <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs"
                onClick={() => void patchScheduled(s.id, { status: "cancelled" })}>
                <X className="me-1 h-3 w-3" aria-hidden />
                {ts("cancel")}
              </Button>
            )}
          </div>
          {(s.status === "skipped" || s.status === "failed") && s.reason_code && (
            <p className="text-muted-foreground mt-0.5 ps-5">{ts(`reason.${s.reason_code}` as never)}</p>
          )}
          {s.status === "unknown" && (
            <div className="mt-1 ps-5">
              <p className="font-medium">{ts("reconcile.title")}</p>
              <p className="text-muted-foreground">{ts("reconcile.body")}</p>
              <div className="mt-1 flex gap-1">
                <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs"
                  onClick={() => void patchScheduled(s.id, { reconcile: "sent" })}>{ts("reconcile.markSent")}</Button>
                <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs"
                  onClick={() => void patchScheduled(s.id, { reconcile: "failed" })}>{ts("reconcile.markFailed")}</Button>
              </div>
            </div>
          )}
        </li>
      ))}
    </ul>
  ) : null;

  const dialogs = (
    <>
      <ReminderDialog conversationId={conversationId} open={reminderOpen} onOpenChange={setReminderOpen} />

      <Dialog open={scheduleOpen} onOpenChange={setScheduleOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>{ts("schedule")}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <label className="block text-xs font-medium">
              {ts("message")}
              <Textarea value={message} maxLength={SCHEDULED_REPLY_LIMITS.contentChars} rows={3} autoFocus
                onChange={(e) => setMessage(e.target.value)} className="customer-text mt-1 max-h-40 font-normal" data-schedule-message />
            </label>
            <label className="block text-xs font-medium">
              {ts("sendAt")}
              <DatePicker time label={ts("sendAt")} value={when} onChange={(v) => setWhen(v)} variant="field" className="mt-1" />
              <span className="text-muted-foreground mt-1 block font-normal">{tZone("inZone", { zone: zoneShort })}</span>
            </label>
            <p className="text-muted-foreground text-xs">{channel === "instagram" ? ts("hintInstagram") : ts("hintWhatsapp")}</p>
          </div>
          <DialogFooter>
            <Button type="button" disabled={busy || !when || !message.trim()} onClick={() => void saveSchedule()}>
              {busy && <Loader2 className="me-1 h-4 w-4 animate-spin" aria-hidden />}
              {ts("confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );

  return { menuItems, list, dialogs };
}

interface ReminderDialogProps {
  conversationId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Change this pending reminder (its time and note) instead of adding one. */
  reminder?: Pick<ConversationReminder, "id" | "remind_at" | "note"> | null;
}

/** Set a reminder or snooze for one conversation. Opened from the composer's tools and the thread header's bell. */
export function ReminderDialog({ conversationId, open, onOpenChange, reminder = null }: ReminderDialogProps) {
  const t = useTranslations("Inbox.reminders");
  const format = useFormatter();
  const tZone = useTranslations("TimeZonePicker");
  const { timeZone, zoneShort } = useWorkspaceTime();
  const [when, setWhen] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  // The calendar or the time wheels, one at a time, inside the dialog.
  const [picker, setPicker] = useState<"date" | "time" | null>(null);

  // Each opening starts an hour from now with an empty note.
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const openKey = open ? `${conversationId}:${reminder?.id ?? ""}` : null;
  if (openKey !== openedFor) {
    setOpenedFor(openKey);
    if (openKey) {
      setWhen(toLocalInput(reminder ? new Date(reminder.remind_at) : presetTime("oneHour", timeZone), timeZone));
      setNote(reminder?.note ?? "");
      setPicker(null);
    }
  }

  const save = async (kind: ConversationReminderKind) => {
    const at = fromZonedInput(when, timeZone);
    if (!at || busy) return;
    setBusy(true);
    try {
      const res = reminder
        ? await authFetch(`/api/inbox/reminders/${encodeURIComponent(reminder.id)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ remind_at: at.toISOString(), note: note.trim() }),
          })
        : await authFetch("/api/inbox/reminders", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ conversation_id: conversationId, kind, remind_at: at.toISOString(), note: note.trim() || undefined }),
          });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: unknown } | null;
        toast.error(t(`errors.${errorKey(data?.error, REMINDER_ERRORS)}` as never));
        return;
      }
      onOpenChange(false);
      window.dispatchEvent(new Event(SNOOZES_CHANGED_EVENT));
    } catch {
      toast.error(t("errors.failed"));
    } finally {
      setBusy(false);
    }
  };

  // The chosen time in words ("Sat, Dec 6 · 9:00 AM"), and each preset's own time under its name.
  const picked = when ? fromZonedInput(when, timeZone) : null;
  const pickedLabel = picked && !Number.isNaN(picked.getTime())
    ? format.dateTime(picked, { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : null;
  const pickedDay = picked && !Number.isNaN(picked.getTime()) ? format.dateTime(picked, { timeZone, weekday: "short", month: "short", day: "numeric", year: picked.getFullYear() === new Date().getFullYear() ? undefined : "numeric" }) : "—";
  const pickerButton = (open: boolean) => cn(
    "inline-flex h-10 items-center gap-2 rounded-xl px-3 text-sm tabular-nums ring-1 transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
    open ? "bg-primary/8 text-primary ring-primary/40" : "bg-muted/70 hover:bg-muted ring-transparent"
  );
  const pickedTime = picked && !Number.isNaN(picked.getTime()) ? format.dateTime(picked, { timeZone, hour: "numeric", minute: "2-digit" }) : "—";
  const field = "bg-muted/70 focus-visible:bg-card mt-1.5 rounded-xl border-transparent shadow-none";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-2.5 sm:max-w-[420px]" data-support-area="inbox.thread.follow-up-dialog">
        <DialogHeader className="flex-row items-center gap-3">
          <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-xl bg-amber-500/14 text-amber-600 dark:text-amber-400">
            <BellRing className="size-5" />
          </span>
          <div className="min-w-0">
            <DialogTitle>{reminder ? t("changeTitle") : t("title")}</DialogTitle>
            <p aria-live="polite" className="text-muted-foreground mt-0.5 truncate text-[13px] tabular-nums">{pickedLabel ?? "—"}</p>
          </div>
        </DialogHeader>
        <div className="space-y-2.5">
          {/* Quick picks as tiles: the name, then the time it means; the one in use is highlighted. */}
          <div role="group" aria-label={t("remindAt")} className="grid grid-cols-2 gap-2">
            {(["oneHour", "threeHours", "tomorrow", "nextWeek"] as const).map((p) => {
              const at = presetTime(p, timeZone);
              const on = when === toLocalInput(at, timeZone);
              return (
                <button
                  key={p}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setWhen(toLocalInput(at, timeZone))}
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
          {/* Or any day and time: the date on a calendar, the time on wheels. */}
          <div role="group" aria-label={t("remindAt")}>
            <p className="text-[12px] font-semibold">{t("remindAt")}</p>
            <div className="mt-1.5 flex flex-wrap gap-2">
              <button type="button" aria-expanded={picker === "date"} aria-label={`${t("clock.date")}: ${pickedDay}`}
                onClick={() => setPicker((v) => (v === "date" ? null : "date"))}
                className={cn(pickerButton(picker === "date"), "min-w-0 flex-1 basis-36 justify-start")}>
                <CalendarDays className="size-4 shrink-0 opacity-70" aria-hidden />
                <span className="truncate">{pickedDay}</span>
              </button>
              <button type="button" aria-expanded={picker === "time"} aria-label={`${t("clock.time")}: ${pickedTime}`}
                onClick={() => setPicker((v) => (v === "time" ? null : "time"))}
                className={cn(pickerButton(picker === "time"), "grow justify-center sm:grow-0")}>
                <Clock className="size-4 shrink-0 opacity-70" aria-hidden />
                {pickedTime}
              </button>
            </div>
            {/* The calendar opens right here in the dialog, under the date and time. */}
            {picker === "date" && (
              <MonthCalendar className="mt-1.5" value={when.slice(0, 10)} min={toLocalInput(new Date(), timeZone).slice(0, 10)}
                onChange={(day) => setWhen(`${day}T${when.slice(11, 16) || "09:00"}`)} />
            )}
            {/* The time wheels open right here in the dialog, under the date and time. */}
            {picker === "time" && (
              <TimeWheels className="mt-1.5" value={when.slice(11, 16)}
                onChange={(time) => setWhen(`${when.slice(0, 10) || toLocalInput(new Date(), timeZone).slice(0, 10)}T${time}`)} />
            )}
            <p className="text-muted-foreground mt-1 text-[11px]">{tZone("inZone", { zone: zoneShort })}</p>
          </div>
          <label className="block text-[12px] font-semibold">
            {t("note")}
            <Textarea value={note} maxLength={CONVERSATION_REMINDER_LIMITS.noteChars} placeholder={t("notePlaceholder")} rows={1}
              onChange={(e) => setNote(e.target.value)} className={cn(field, "field-sizing-content min-h-10 max-h-32 resize-none py-2 font-normal")} />
          </label>
        </div>
        <DialogFooter className="min-w-0 items-stretch gap-2 py-3 sm:items-center sm:gap-2">
          {!reminder && <p id="reminder-snooze-help" className="sr-only">{t("snoozeHelp")}</p>}
          {!reminder && (
            <Button type="button" variant="outline" className="rounded-full" title={t("snoozeHelp")} aria-describedby="reminder-snooze-help" disabled={busy || !when} onClick={() => void save("snooze")}>
              <Clock className="size-4" aria-hidden />
              {t("snooze")}
            </Button>
          )}
          <Button type="button" className="rounded-full" disabled={busy || !when} onClick={() => void save("reminder")}>
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <BellRing className="size-4" aria-hidden />}
            {t("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The thread's follow-up banner (top of the chat): the member's due or next
 * reminder on this conversation, with Done and Change; a snooze shows with
 * Wake. Reads /api/inbox/reminders and follows SNOOZES_CHANGED_EVENT.
 */
export function ReminderBanner({ conversationId, readOnly }: { conversationId: string; readOnly: boolean }) {
  const t = useTranslations("Inbox.reminders");
  const format = useFormatter();
  const [reminders, setReminders] = useState<ConversationReminder[]>([]);
  const [changing, setChanging] = useState<ConversationReminder | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await authFetch(`/api/inbox/reminders?conversation_id=${encodeURIComponent(conversationId)}`);
      if (res.ok) setReminders(((await res.json()) as { reminders: ConversationReminder[] }).reminders);
    } catch {
      // Advisory: nothing shows when the read fails.
    }
  }, [conversationId]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 60_000);
    const onChange = () => void load();
    window.addEventListener(SNOOZES_CHANGED_EVENT, onChange);
    return () => {
      clearInterval(timer);
      window.removeEventListener(SNOOZES_CHANGED_EVENT, onChange);
    };
  }, [load]);

  const visible = reminders
    .filter((r) => r.conversation_id === conversationId && (r.status === "pending" || r.status === "fired"))
    .sort((a, b) => (a.status === "fired" ? -1 : b.status === "fired" ? 1 : Date.parse(a.remind_at) - Date.parse(b.remind_at)));
  const current = visible[0];
  if (!current) return null;

  const when = format.dateTime(new Date(current.remind_at), { dateStyle: "medium", timeStyle: "short" });
  const done = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await authFetch(`/api/inbox/reminders/${encodeURIComponent(current.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: current.status === "fired" ? "dismissed" : "cancelled" }),
      });
      if (!res.ok) {
        toast.error(t("errors.failed"));
        return;
      }
      toast.success(current.kind === "snooze" ? t("woken") : t("cleared"));
      window.dispatchEvent(new Event(SNOOZES_CHANGED_EVENT));
      await load();
    } catch {
      toast.error(t("errors.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="status" data-reminder-banner data-support-area="inbox.thread.follow-up-bar" className="border-border bg-muted/50 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b px-3 py-2 text-[13px] @md:px-4">
      <BellRing className="text-primary h-4 w-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 basis-40">
        <strong className="text-foreground font-semibold">
          {current.status === "fired" ? t("due") : current.kind === "snooze" ? t("snoozedUntil", { when }) : t("followUp", { when })}
        </strong>
        {current.note ? <span className="text-muted-foreground"> · {current.note}</span> : null}
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        <Button type="button" variant="outline" size="sm" className="h-7 px-2.5 text-xs" disabled={busy || readOnly} onClick={() => void done()}>
          {current.status === "fired" ? t("dismiss") : current.kind === "snooze" ? t("wake") : t("done")}
        </Button>
        {current.kind === "reminder" && current.status === "pending" && (
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2.5 text-xs" disabled={readOnly} onClick={() => setChanging(current)}>
            {t("change")}
          </Button>
        )}
      </span>
      <ReminderDialog
        conversationId={conversationId}
        open={changing !== null}
        onOpenChange={(open) => !open && setChanging(null)}
        reminder={changing}
      />
    </div>
  );
}
