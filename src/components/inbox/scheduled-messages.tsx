"use client";

// A chat's scheduled messages: the window that writes, changes or restarts one, and a row of the list above the text box.
// A04 (218), `tools` (features.schedule_tools): quick times, repeats, pause, change and duplicate. Without it both are as before.
import { useEffect, useRef, useState } from "react";
import { CalendarClock, CopyPlus, Loader2, MoreHorizontal, PauseCircle, Pencil, PlayCircle, Repeat, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Bdi } from "@/components/ui/bdi";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { OptionSelect } from "@/components/ui/option-select";
import { Textarea } from "@/components/ui/textarea";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { addDays } from "@/lib/analytics/range";
import { authFetch } from "@/lib/auth/client";
import { useFormatter } from "@/lib/format/use-formatter";
import { REPEAT_MAX_DAYS, REPEAT_MAX_SKIPS, REPEAT_RULES, REPEAT_STOPS, type RepeatRule } from "@/lib/inbox/schedule-tools-contract";
import { dayInZone, fromZonedInput } from "@/lib/time/workspace-time";
import { SCHEDULED_REPLY_LIMITS, SCHEDULED_REPLY_REASONS, type Channel, type ScheduledReply } from "@/types";
import { QuickTimes } from "./quick-times";

const ERRORS = [
  "past", "tooFarWhatsapp", "tooFarInstagram", "windowClosed", "humanAgentOff", "empty",
  "tooLongInstagram", "tooLong", "notFound", "notPending", "forbidden", "demo_workspace", "workspace_manual_blocked",
  "notPaused", "newTimeNeeded", "repeatEndTooEarly", "repeatTooLong", "repeatWeekday", "repeatExists", "repeatEnded", "repeatNotPossible",
] as const;

/** Why a message did not go out, as the key under Inbox.scheduled.reason; one this screen does not know gets the general text. */
export const reasonKey = (reason: string): string => ((SCHEDULED_REPLY_REASONS as readonly string[]).includes(reason) ? reason : "other");

export interface Refusal { error?: unknown; reason?: unknown }

/** A write to the scheduled replies: null once stored, else the server's refusal. */
export async function writeScheduled(id: string | null, body: unknown): Promise<Refusal | null> {
  try {
    const res = await authFetch(`/api/inbox/scheduled-replies${id ? `/${id}` : ""}`, {
      method: id ? "PATCH" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return res.ok ? null : ((await res.json().catch(() => null)) as Refusal | null) ?? {};
  } catch {
    return {};
  }
}

/** A refusal whose window is gone: what was written there stays on the screen until the member closes it. */
export const refusedWithWords = (title: string, words: string) => toast.error(title, {
  description: words, duration: Infinity, closeButton: true, descriptionClassName: "customer-text max-h-40 overflow-y-auto break-words whitespace-pre-wrap",
});

/** Says a refusal in the member's language; `words`: what was written, when its window is gone. */
export function useSayRefusal(tools: boolean) {
  const t = useTranslations("Inbox.scheduled");
  return ({ error, reason }: Refusal, changing: boolean, words?: string) => {
    const known = typeof error === "string" && (ERRORS as readonly string[]).includes(error);
    const why = error === "repeatNotPossible" && (REPEAT_STOPS as readonly unknown[]).includes(reason) ? t(`reason.${reason as string}` as never) : undefined;
    const title = t(`errors.${known ? error : changing && tools ? "changeFailed" : "failed"}` as never);
    if (words) refusedWithWords(why ? `${title} ${why}` : title, words);
    else toast.error(title, why ? { description: why } : undefined);
  };
}

export interface ScheduleForm {
  id: number;
  open: boolean;
  /** `resume`: a paused message whose time has passed; it needs a new one. */
  mode: "new" | "edit" | "resume";
  /** The message being changed. */
  reply?: ScheduledReply;
  text: string;
  /** A datetime-local value; empty for a duplicate. */
  when: string;
  /** Started with the composer's text, which goes once the message is stored. */
  fromComposer?: boolean;
}

/** The body of a change: only what the member changed, so another member's change meanwhile stays. Null: nothing changed. */
export function scheduleChange(form: ScheduleForm, now: { text: string; when: string; sendAt: string; rule: string; until: string }): Record<string, unknown> | null {
  const old = form.reply?.repeat;
  const repeat = old ? { ...(now.rule !== old.rule ? { rule: now.rule } : {}), ...(now.until !== old.until ? { until: now.until } : {}) } : {};
  const body = {
    ...(now.text.trim() !== form.text.trim() ? { content: now.text } : {}),
    ...(now.when !== form.when ? { send_at: now.sendAt } : {}),
    ...(Object.keys(repeat).length ? { repeat } : {}),
  };
  return Object.keys(body).length ? body : null;
}

/** What is wrong with a repeat before it is sent, as the server would say it. */
export function repeatProblem(rule: RepeatRule | "", day: string, until: string, today: string): "repeatEndTooEarly" | "repeatTooLong" | "repeatWeekday" | null {
  if (!rule) return null;
  if (day && until < day) return "repeatEndTooEarly";
  if (until > addDays(today, REPEAT_MAX_DAYS)) return "repeatTooLong";
  return rule === "weekdays" && day && new Date(`${day}T00:00:00Z`).getUTCDay() % 6 === 0 ? "repeatWeekday" : null;
}

const DAY_MS = 86_400_000;

/** How many days ahead a time may still lie. The server counts a single message from when it was made; a new one and a repeat from now. */
export function daysLeft(channel: Channel, reply?: Pick<ScheduledReply, "created_at" | "repeat">, now: Date = new Date()): number {
  const max = SCHEDULED_REPLY_LIMITS.maxDaysAhead[channel === "instagram" ? "instagram" : "whatsapp"];
  return reply && !reply.repeat ? max - Math.max(0, now.getTime() - Date.parse(reply.created_at)) / DAY_MS : max;
}
/** No later time is left for this message (the server stays a minute inside the limit): only a new one can go out. */
export const isTooOld = (reply: ScheduledReply): boolean => daysLeft(reply.channel, reply) * DAY_MS <= 60_000;

/** One form; give it `key={form.id}`, so the next one starts fresh. */
export function ScheduleDialog({ conversationId, channel, form, tools, onClose, onSaved, onRefused, onLost }: {
  conversationId: string;
  channel: Channel;
  form: ScheduleForm;
  tools: boolean;
  onClose: () => void;
  onSaved: () => void;
  /** Refused while the window is open: the list behind it may be old. */
  onRefused: () => void;
  /** Refused after the member went to another chat: the words of a new message. True when this one's composer keeps them. */
  onLost: (text: string) => boolean;
}) {
  const t = useTranslations("Inbox.scheduled");
  const tZone = useTranslations("TimeZonePicker");
  const { timeZone, zoneShort } = useWorkspaceTime();
  const say = useSayRefusal(tools);
  const { mode, reply } = form;
  const [message, setMessage] = useState(form.text);
  const [when, setWhen] = useState(form.when);
  const now = new Date();
  const today = dayInZone(now, timeZone);
  const [rule, setRule] = useState<RepeatRule | "">(reply?.repeat?.rule ?? "");
  const [until, setUntil] = useState(reply?.repeat?.until ?? addDays(today, 30));
  const [busy, setBusy] = useState(false);
  const problemId = "schedule-problem";
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const day = when.slice(0, 10);
  const maxDays = daysLeft(channel, reply, now);
  // The hour the clocks skip has no such time.
  const noSuchTime = !!when && !fromZonedInput(when, timeZone);
  const repeats = tools && mode !== "resume" && (mode === "new" || !!reply?.repeat);
  const problem = repeats ? repeatProblem(rule, day, until, today) : null;

  const save = async () => {
    const at = fromZonedInput(when, timeZone);
    if (!at || busy) return;
    const sendAt = at.toISOString();
    const body = mode === "resume" ? { status: "pending", send_at: sendAt }
      : mode === "edit" ? scheduleChange(form, { text: message, when, sendAt, rule, until })
      : { conversation_id: conversationId, content: message, send_at: sendAt, ...(repeats && rule ? { repeat: { rule, until } } : {}) };
    if (!body) return onClose();
    setBusy(true);
    const refusal = await writeScheduled(reply?.id ?? null, body);
    setBusy(false);
    if (!refusal) return onSaved();
    if (mounted.current) {
      say(refusal, mode !== "new");
      return onRefused();
    }
    // The window is gone: what was written goes back to the chat's composer, or shows with the refusal.
    const written = mode === "new" || (mode === "edit" && message.trim() !== form.text.trim());
    say(refusal, mode !== "new", written && !(mode === "new" && onLost(message)) ? message : undefined);
  };

  return (
    // Stays while it saves, so a refusal finds the words where they were.
    <Dialog open={form.open} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="sm:max-w-md" data-support-area="inbox.thread.schedule-dialog">
        <DialogHeader><DialogTitle>{t(mode === "new" ? "schedule" : mode === "edit" ? "editTitle" : "newTimeTitle")}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          {mode === "resume" ? (
            <p dir="auto" className="customer-text bg-muted/50 line-clamp-4 rounded-lg px-3 py-2 text-sm break-words whitespace-pre-wrap">{form.text}</p>
          ) : (
            <label className="block text-xs font-medium">
              {t("message")}
              <Textarea value={message} maxLength={SCHEDULED_REPLY_LIMITS.contentChars} rows={3} autoFocus
                onChange={(e) => setMessage(e.target.value)} className="customer-text mt-1 max-h-40 font-normal" data-schedule-message />
            </label>
          )}
          {tools && <QuickTimes label={t("sendAt")} value={when} onChange={setWhen} maxDays={maxDays} />}
          <label className="block text-xs font-medium">
            {t("sendAt")}
            <DatePicker time label={t("sendAt")} value={when} onChange={(v) => setWhen(v)} variant="field" className="mt-1" today={today}
              invalid={noSuchTime || problem === "repeatWeekday"} aria-describedby={noSuchTime || problem === "repeatWeekday" ? problemId : undefined}
              {...(tools ? { min: today, max: dayInZone(new Date(now.getTime() + maxDays * DAY_MS), timeZone) } : {})} />
            <span className="text-muted-foreground mt-1 block font-normal">{tZone("inZone", { zone: zoneShort })}</span>
          </label>
          {repeats && (
            <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2">
              <div className="min-w-0 text-xs font-medium">
                <span aria-hidden>{t("repeat.label")}</span>
                <OptionSelect aria-label={t("repeat.label")} value={rule} onValueChange={(next) => setRule(next as RepeatRule | "")} className="mt-1 w-full font-normal"
                  options={[...(reply?.repeat ? [] : [{ value: "", label: t("repeat.none") }]), ...REPEAT_RULES.map((r) => ({ value: r, label: t(`repeat.${r}`) }))]} />
              </div>
              {rule && (
                <div className="min-w-0 text-xs font-medium">
                  <span aria-hidden>{t("repeat.until")}</span>
                  <DatePicker label={t("repeat.until")} value={until} onChange={setUntil} variant="field" className="mt-1 font-normal" today={today}
                    min={day || today} max={addDays(today, REPEAT_MAX_DAYS)} invalid={!noSuchTime && !!problem && problem !== "repeatWeekday"}
                    aria-describedby={!noSuchTime && problem && problem !== "repeatWeekday" ? problemId : undefined} />
                </div>
              )}
            </div>
          )}
          {(noSuchTime || problem) && <p id={problemId} role="alert" className="text-destructive text-xs">{noSuchTime ? t("newTimeTitle") : t(`errors.${problem!}`)}</p>}
          <p className="text-muted-foreground text-xs">
            {repeats && rule ? t("repeat.hint", { count: REPEAT_MAX_SKIPS }) : channel === "instagram" ? t("hintInstagram") : t("hintWhatsapp")}
          </p>
        </div>
        <DialogFooter>
          <Button type="button" disabled={busy || !when || noSuchTime || !message.trim() || !!problem} onClick={() => void save()}>
            {busy && <Loader2 className="me-1 h-4 w-4 animate-spin" aria-hidden />}
            {t(mode === "new" ? "confirm" : mode === "edit" ? "save" : "resume")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export type ScheduledAction = "edit" | "pause" | "resume" | "duplicate" | "cancel";

/** What the menu of a message offers. Only its maker or an admin changes it; everybody who may write can duplicate it, while a new one can be scheduled. */
export function scheduledActions(reply: Pick<ScheduledReply, "status">, mayChange: boolean, mayDuplicate = true): ScheduledAction[] {
  if (reply.status === "unknown") return [];
  const own: ScheduledAction[] = !mayChange ? [] : reply.status === "pending" ? ["edit", "pause"] : reply.status === "paused" ? ["resume", "edit"] : [];
  return [...own, ...(mayDuplicate ? (["duplicate"] as const) : []), ...(own.length ? (["cancel"] as const) : [])];
}

/** The rows shown: of a repeat only the newest message that did not go out, or a daily one would fill the list. */
export function shownScheduled(rows: readonly ScheduledReply[]): ScheduledReply[] {
  const over = (row: ScheduledReply) => row.status === "skipped" || row.status === "failed";
  return rows.filter((row, i) => !row.repeat || !over(row) || !rows.some((other, j) => j > i && over(other) && other.repeat?.series_id === row.repeat!.series_id));
}

/** A message of a repeat that did not go out, with none after it: the repeat is over. */
export function repeatOver(row: ScheduledReply, rows: readonly ScheduledReply[]): boolean {
  return !!row.repeat && (row.status === "skipped" || row.status === "failed")
    && !rows.some((other) => other.repeat?.series_id === row.repeat!.series_id && ["pending", "paused", "sending"].includes(other.status));
}

const ACTION_ICON = { edit: Pencil, pause: PauseCircle, resume: PlayCircle, duplicate: CopyPlus, cancel: X };

/** A scheduled message with its menu (tools on). `ended`: its repeat is over. `children`: the question of an unclear send. */
export function ScheduledRow({ reply, ended = false, actions, onAction, children }: {
  reply: ScheduledReply; ended?: boolean; actions: ScheduledAction[]; onAction: (action: ScheduledAction) => void; children?: React.ReactNode;
}) {
  const t = useTranslations("Inbox.scheduled");
  const format = useFormatter();
  const when = format.dateTime(new Date(reply.send_at), { dateStyle: "medium", timeStyle: "short" });
  const { repeat } = reply;
  const Icon = reply.status === "paused" ? PauseCircle : repeat && !ended ? Repeat : CalendarClock;
  const name = (action: ScheduledAction) => (action === "cancel" && repeat ? t("endRepeat") : action === "edit" ? t("edit") : t(action));
  return (
    <li className="bg-muted/50 rounded-md px-2 py-1 text-xs" data-scheduled={reply.status}>
      <div className="flex items-center gap-2">
        <Icon className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="truncate">{t(`status.${reply.status}`)} · {when} · <Bdi>{reply.content}</Bdi></p>
          {repeat && (
            <p className="text-muted-foreground">
              {ended ? t("errors.repeatEnded") : t("repeat.line", { rule: t(`repeat.${repeat.rule}`), until: format.dateTime(new Date(`${repeat.until}T00:00:00Z`), { dateStyle: "medium", timeZone: "UTC" }) })}
              {repeat.skipped_in_row > 0 && ` · ${t("repeat.skipped", { count: repeat.skipped_in_row })}`}
            </p>
          )}
          {(reply.status === "skipped" || reply.status === "failed") && reply.reason_code && (
            <p className="text-muted-foreground">{t(`reason.${reasonKey(reply.reason_code)}` as never)}</p>
          )}
        </div>
        {actions.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger aria-label={t("options", { when })} title={t("options", { when })} data-scheduled-menu
              className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/50 grid size-7 shrink-0 place-items-center rounded-full outline-none focus-visible:ring-2 pointer-coarse:size-11">
              <MoreHorizontal className="size-4" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-40">
              {actions.map((action) => {
                const ActionIcon = ACTION_ICON[action];
                return (
                  <DropdownMenuItem key={action} variant={action === "cancel" ? "destructive" : "default"} onClick={() => onAction(action)} data-scheduled-action={action}>
                    <ActionIcon aria-hidden />
                    {name(action)}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {children}
    </li>
  );
}
