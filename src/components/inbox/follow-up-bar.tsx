"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BellRing, CalendarClock, CalendarDays, Clock, Loader2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useFormatter } from "@/lib/format/use-formatter";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth/client";
import { cn } from "@/lib/utils";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { fromZonedInput } from "@/lib/time/workspace-time";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { PanelIcon } from "./panel-icon";
import { TimeWheels } from "./time-wheels";
import { MonthCalendar } from "./month-calendar";
import { presetTime, QuickTimes, toLocalInput } from "./quick-times";
import { isTooOld, reasonKey, refusedWithWords, repeatOver, ScheduleDialog, scheduledActions, ScheduledRow, shownScheduled, useSayRefusal, writeScheduled, type ScheduledAction, type ScheduleForm } from "./scheduled-messages";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  CONVERSATION_REMINDER_LIMITS,
  type Channel,
  type ConversationReminder,
  type ConversationReminderKind,
  type ScheduledReply,
} from "@/types";

/** Fired when the member's snoozes change, so the inbox list can hide or show the conversation. */
export const SNOOZES_CHANGED_EVENT = "inbox:snoozes-changed";

export { presetTime, toLocalInput, type ReminderPreset } from "./quick-times";

/** A server error code as the key under Inbox.reminders.errors. */
export function errorKey(code: unknown, known: readonly string[]): string {
  return typeof code === "string" && known.includes(code) ? code : "failed";
}
const REMINDER_ERRORS = ["past", "tooFar", "notFound", "forbidden", "messageNotFound", "emailUnavailable"] as const;
/** The answer of GET /api/inbox/reminders; email_available only while INBOX_SCHEDULE_TOOLS_ENABLED is on. */
type RemindersAnswer = { reminders: ConversationReminder[]; email_available?: boolean };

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
  /** A new message was refused after the member went to another chat: its words, and whether they began as the composer's. True when this chat's composer keeps them. */
  onLost?: (text: string, fromComposer: boolean) => boolean;
  /** A04 (218), features.schedule_tools: quick times, repeats, pause, change and duplicate. */
  scheduleTools?: boolean;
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
export function useFollowUps({ conversationId, channel, draftText, readOnly, scheduleDisabled, onScheduled, onLost, scheduleTools = false,
  hideReminders = false, scheduleHidden = false }: FollowUpsOptions) {
  const t = useTranslations("Inbox.reminders");
  const ts = useTranslations("Inbox.scheduled");
  const { timeZone } = useWorkspaceTime();
  const { user, canEditSettings } = useAuth();
  const format = useFormatter();
  const say = useSayRefusal(scheduleTools);
  const [{ reminders, email_available: emailAvailable = false }, setAnswer] = useState<RemindersAnswer>({ reminders: [] });
  const [scheduled, setScheduled] = useState<ScheduledReply[]>([]);
  const [reminderOpen, setReminderOpen] = useState(false);
  /** The scheduling window: a new message, a change, or a new time for a paused one. */
  const [form, setForm] = useState<ScheduleForm | null>(null);
  const formCount = useRef(0);
  const writing = useRef(false);
  // The composer stays mounted when another chat is opened: its windows close, so a reply written for one is never saved to the next.
  const [openFor, setOpenFor] = useState(conversationId);
  if (openFor !== conversationId) {
    setOpenFor(conversationId);
    setForm(null);
    setReminderOpen(false);
  }
  // The open chat, for an answer that comes late; null once the composer is gone.
  const openedFor = useRef<string | null>(null);
  useEffect(() => { openedFor.current = conversationId; return () => { openedFor.current = null; }; }, [conversationId]);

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
      if (r.ok) setAnswer((await r.json()) as RemindersAnswer);
      if (s.ok) setScheduled(((await s.json()) as { scheduled_replies: ScheduledReply[] }).scheduled_replies);
    } catch {
      // An extra: a failed read shows nothing rather than an error over the thread.
    }
  }, [conversationId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set after the request answers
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

  const patchReminder = async (id: string, body: unknown) => {
    const refusal = await writeReminder(id, body);
    if (refusal) return void toast.error(t(`errors.${errorKey(refusal.error, REMINDER_ERRORS)}` as never));
    await load();
    window.dispatchEvent(new Event(SNOOZES_CHANGED_EVENT));
  };

  const openForm = (next: Omit<ScheduleForm, "id" | "open">) => setForm({ ...next, id: ++formCount.current, open: true });
  const closeForm = (id: number) => setForm((now) => (now?.id === id ? { ...now, open: false } : now));
  const openSchedule = () => openForm({ mode: "new", text: draftText, when: toLocalInput(presetTime("oneHour", timeZone), timeZone), fromComposer: true });
  const saved = async (stored: ScheduleForm) => {
    closeForm(stored.id);
    if (stored.fromComposer) onScheduled();
    await load();
  };

  const duplicate = (reply: ScheduledReply) => openForm({ mode: "new", text: reply.content, when: "" });

  /** Pause, go on, cancel or say what became of it: one at a time. */
  const patchScheduled = async (reply: ScheduledReply, body: unknown) => {
    if (writing.current) return;
    writing.current = true;
    const refusal = await writeScheduled(reply.id, body).finally(() => { writing.current = false; });
    // Its time passed during the pause: ask for a new one.
    if (refusal?.error === "newTimeNeeded" && openedFor.current === reply.conversation_id)
      return isTooOld(reply) ? duplicate(reply) : openForm({ mode: "resume", reply, text: reply.content, when: "" });
    if (refusal) say(refusal, true);
    // Also after a refusal: another member or the worker may have changed it.
    await load();
    // The row is gone and the focus with it: the next row's menu, or the button that schedules.
    requestAnimationFrame(() => {
      if (openedFor.current === reply.conversation_id && document.activeElement === document.body)
        document.querySelector<HTMLElement>("[data-scheduled-menu], [data-composer-more]")?.focus();
    });
  };
  const act = (reply: ScheduledReply, action: ScheduledAction) => {
    if (action === "duplicate") duplicate(reply);
    else if (action === "edit") openForm({ mode: "edit", reply, text: reply.content, when: toLocalInput(new Date(reply.send_at), timeZone) });
    else void patchScheduled(reply, { status: action === "cancel" ? "cancelled" : action === "pause" ? "paused" : "pending" });
  };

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

  const reconcile = (s: ScheduledReply) => (
    <div className="mt-1 ps-5">
      <p className="font-medium">{ts("reconcile.title")}</p>
      <p className="text-muted-foreground">{ts("reconcile.body")}</p>
      <div className="mt-1 flex gap-1">
        <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs"
          onClick={() => void patchScheduled(s, { reconcile: "sent" })}>{ts("reconcile.markSent")}</Button>
        <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs"
          onClick={() => void patchScheduled(s, { reconcile: "failed" })}>{ts("reconcile.markFailed")}</Button>
      </div>
    </div>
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
      {scheduled.length > 0 && (scheduleTools ? shownScheduled(scheduled).map((s) => (
        <ScheduledRow key={s.id} reply={s} ended={repeatOver(s, scheduled)} onAction={(action) => act(s, action)}
          actions={readOnly ? [] : scheduledActions(s, canEditSettings || (!!user && s.created_by_user_id === user.id), !scheduleDisabled)}>
          {s.status === "unknown" && reconcile(s)}
        </ScheduledRow>
      )) : scheduled.map((s) => (
        <li key={s.id} className="bg-muted/50 rounded-md px-2 py-1 text-xs">
          <div className="flex items-center gap-2">
            <CalendarClock className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">
              {ts(`status.${s.status}` as never)} · {when_(s.send_at)} · {s.content}
            </span>
            {s.status === "pending" && (
              <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs"
                onClick={() => void patchScheduled(s, { status: "cancelled" })}>
                <X className="me-1 h-3 w-3" aria-hidden />
                {ts("cancel")}
              </Button>
            )}
          </div>
          {(s.status === "skipped" || s.status === "failed") && s.reason_code && (
            <p className="text-muted-foreground mt-0.5 ps-5">{ts(`reason.${reasonKey(s.reason_code)}` as never)}</p>
          )}
          {s.status === "unknown" && reconcile(s)}
        </li>
      )))}
    </ul>
  ) : null;

  const dialogs = (
    <>
      <ReminderDialog conversationId={conversationId} open={reminderOpen} onOpenChange={setReminderOpen} emailAvailable={emailAvailable} />
      {form && (
        <ScheduleDialog key={form.id} conversationId={conversationId} channel={channel} form={form} tools={scheduleTools}
          onClose={() => closeForm(form.id)} onSaved={() => void saved(form)} onRefused={() => void load()}
          onLost={(text) => onLost?.(text, form.fromComposer === true) ?? false} />
      )}
    </>
  );

  return { menuItems, list, dialogs };
}

/** A write to the reminders: null once stored, else the server's refusal. */
async function writeReminder(id: string | null, body: unknown): Promise<{ error?: unknown } | null> {
  try {
    const res = await authFetch(`/api/inbox/reminders${id ? `/${encodeURIComponent(id)}` : ""}`, {
      method: id ? "PATCH" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return res.ok ? null : ((await res.json().catch(() => null)) as { error?: unknown } | null) ?? {};
  } catch {
    return {};
  }
}

interface ReminderDialogProps {
  conversationId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Change this pending reminder (its time and note) instead of adding one. */
  reminder?: Pick<ConversationReminder, "id" | "remind_at" | "note" | "message_id" | "also_email"> | null;
  /** A04 (197): the message a new reminder is about; its alert opens the chat there. */
  messageId?: string | null;
  /** A04 (197): this server sends emails, so the reminder can come by email too. */
  emailAvailable?: boolean;
}

/** Set a reminder or snooze for one conversation. Opened from the composer's tools and the thread header's bell. */
export function ReminderDialog({ conversationId, open, onOpenChange, reminder = null, messageId = null, emailAvailable = false }: ReminderDialogProps) {
  const t = useTranslations("Inbox.reminders");
  const format = useFormatter();
  const tZone = useTranslations("TimeZonePicker");
  const tScheduled = useTranslations("Inbox.scheduled");
  const { timeZone, zoneShort } = useWorkspaceTime();
  const [when, setWhen] = useState("");
  const [note, setNote] = useState("");
  const [email, setEmail] = useState(false);
  const [busy, setBusy] = useState(false);
  // The calendar or the time wheels, one at a time, inside the dialog.
  const [picker, setPicker] = useState<"date" | "time" | null>(null);

  // Each opening starts an hour from now with an empty note.
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const openKey = open ? `${conversationId}:${reminder?.id ?? messageId ?? ""}` : null;
  if (openKey !== openedFor) {
    setOpenedFor(openKey);
    if (openKey) {
      setWhen(toLocalInput(reminder ? new Date(reminder.remind_at) : presetTime("oneHour", timeZone), timeZone));
      setNote(reminder?.note ?? "");
      setEmail(reminder?.also_email === true);
      setBusy(false);
      setPicker(null);
    }
  }
  // Asked after a save: the window may be open for another chat or message by then.
  const shownKey = useRef(openKey);
  useEffect(() => { shownKey.current = openKey; }, [openKey]);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const save = async (kind: ConversationReminderKind) => {
    const at = fromZonedInput(when, timeZone);
    if (!at || busy) return;
    setBusy(true);
    const about = { remind_at: at.toISOString(), note: note.trim() };
    const refusal = reminder
      ? await writeReminder(reminder.id, { ...about, ...(emailAvailable && email !== (reminder.also_email === true) ? { also_email: email } : {}) })
      : await writeReminder(null, {
          conversation_id: conversationId, kind, ...about, note: about.note || undefined,
          ...(messageId ? { message_id: messageId } : {}), ...(emailAvailable && email ? { also_email: true } : {}),
        });
    if (shownKey.current === openKey) setBusy(false);
    if (refusal) {
      const text = t(`errors.${errorKey(refusal.error, REMINDER_ERRORS)}` as never);
      // The window is gone or shows something else: a note written there shows with the refusal.
      const lost = (!mounted.current || shownKey.current !== openKey) && !!about.note && about.note !== (reminder?.note ?? "").trim();
      return void (lost ? refusedWithWords(text, note) : toast.error(text));
    }
    if (shownKey.current === openKey) onOpenChange(false);
    window.dispatchEvent(new Event(SNOOZES_CHANGED_EVENT));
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
    // Stays while it saves, so a refusal finds the note where it was.
    <Dialog open={open} onOpenChange={(next) => { if (next || !busy) onOpenChange(next); }}>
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
          {(reminder ? reminder.message_id : messageId) && <p data-reminder-message className="text-muted-foreground text-xs">{t("aboutMessage")}</p>}
          <QuickTimes label={t("remindAt")} value={when} onChange={setWhen} />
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
            {/* The hour the clocks skip has no such time. */}
            {when && !picked && <p role="alert" className="text-destructive mt-1 text-xs">{tScheduled("newTimeTitle")}</p>}
            <p className="text-muted-foreground mt-1 text-[11px]">{tZone("inZone", { zone: zoneShort })}</p>
          </div>
          <label className="block text-[12px] font-semibold">
            {t("note")}
            <Textarea value={note} maxLength={CONVERSATION_REMINDER_LIMITS.noteChars} placeholder={t("notePlaceholder")} rows={1}
              onChange={(e) => setNote(e.target.value)} className={cn(field, "field-sizing-content min-h-10 max-h-32 resize-none py-2 font-normal")} />
          </label>
          {emailAvailable && (
            <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-1 text-[13px]">
              <Checkbox className="mt-0.5" checked={email} onCheckedChange={(on) => setEmail(on === true)} data-reminder-email />
              <span>
                <span className="block font-semibold">{t("alsoEmail")}</span>
                <span className="text-muted-foreground block text-xs">{t("alsoEmailHint")}</span>
              </span>
            </label>
          )}
        </div>
        <DialogFooter className="min-w-0 items-stretch gap-2 py-3 sm:items-center sm:gap-2">
          {!reminder && !messageId && <p id="reminder-snooze-help" className="sr-only">{t("snoozeHelp")}</p>}
          {!reminder && !messageId && (
            <Button type="button" variant="outline" className="rounded-full" title={t("snoozeHelp")} aria-describedby="reminder-snooze-help" disabled={busy || !picked} onClick={() => void save("snooze")}>
              <Clock className="size-4" aria-hidden />
              {t("snooze")}
            </Button>
          )}
          <Button type="button" className="rounded-full" disabled={busy || !picked} onClick={() => void save("reminder")}>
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
export function ReminderBanner({ conversationId, readOnly, onEmailAvailable }: {
  conversationId: string; readOnly: boolean;
  /** A04 (197): whether this server can send a reminder by email, for the thread's own reminder window. */
  onEmailAvailable?: (available: boolean) => void;
}) {
  const t = useTranslations("Inbox.reminders");
  const format = useFormatter();
  const [reminders, setReminders] = useState<ConversationReminder[]>([]);
  const [emailAvailable, setEmailAvailable] = useState(false);
  const [changing, setChanging] = useState<ConversationReminder | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await authFetch(`/api/inbox/reminders?conversation_id=${encodeURIComponent(conversationId)}`);
      if (!res.ok) return;
      const answer = (await res.json()) as RemindersAnswer;
      setReminders(answer.reminders);
      setEmailAvailable(answer.email_available === true);
      onEmailAvailable?.(answer.email_available === true);
    } catch {
      // Advisory: nothing shows when the read fails.
    }
  }, [conversationId, onEmailAvailable]);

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
        // Another chat may have opened under it.
        open={changing?.conversation_id === conversationId}
        onOpenChange={(open) => !open && setChanging(null)}
        reminder={changing}
        emailAvailable={emailAvailable}
      />
    </div>
  );
}
