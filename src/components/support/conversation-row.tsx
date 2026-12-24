"use client";

// Khaga Support's conversation row and its chips, shared by the panel (khaga-support.tsx) and the /support
// page (support-center/): the ticket chip (CS-0042 · In queue / Assigned / Waiting on you / Resolved), the
// state chip for a conversation without one (Needs a person / Answered by Khaga / With Khaga / With the
// team / Resolved), and the relative time. No data-support-area here (areas.test.ts).

import { useFormatter, useNow, useTranslations } from "next-intl";
import { UserRound } from "lucide-react";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { cn } from "@/lib/utils";
import type { SupportConversationView } from "./support-api";
import { ticketChip } from "./support-files";
import { bucketOf, stateOf } from "./support-buckets";

export const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
export const CARD = "bg-card rounded-2xl shadow-[0_1px_2px_rgb(0_0_0/0.06),0_4px_16px_-6px_rgb(0_0_0/0.12)] ring-1 ring-black/[0.05] dark:ring-white/10";

export const CHIP_TONE = {
  queue: "bg-muted text-muted-foreground",
  assigned: "bg-blue-500/12 text-blue-700 dark:text-blue-300",
  waiting: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  resolved: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
} as const;

/** CS-0042 · In queue / Assigned / Waiting on you / Resolved. */
export function TicketChip({ c }: { c: Pick<SupportConversationView, "ticketKey" | "ticketStatus" | "assigneeName"> }) {
  const t = useTranslations("KhagaSupport");
  const state = ticketChip(c);
  if (!state || !c.ticketKey) return null;
  return (
    <span data-testid="khaga-ticket-chip" data-state={state}
      className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-semibold whitespace-nowrap", CHIP_TONE[state])}>
      <span className="font-mono">{c.ticketKey}</span>·<span>{t(`ticket.${state}`)}</span>
    </span>
  );
}

export function useWhen() {
  const format = useFormatter();
  // A shared clock, so "2 minutes ago" moves on and next-intl has its reference time.
  const now = useNow({ updateInterval: 60_000 });
  return (iso: string) => {
    const d = new Date(iso);
    return now.getTime() - d.getTime() < 7 * 86_400_000 ? format.relativeTime(d, now) : format.dateTime(d, { dateStyle: "medium" });
  };
}

/** A message's own time: the time alone today, the day with it before that. */
export function useMessageTime() {
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  return (iso: string) => {
    const d = new Date(iso);
    const day = (x: Date) => format.dateTime(x, { dateStyle: "short" });
    return format.dateTime(d, day(d) === day(now) ? { timeStyle: "short" } : { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  };
}

/** The one chip a conversation shows (support-buckets.ts stateOf): its ticket, or where it stands without one. */
export function StateChip({ c }: { c: SupportConversationView }) {
  const t = useTranslations("KhagaSupport");
  const state = stateOf(c);
  if (state === "ticket") return <TicketChip c={c} />;
  const [label, tone] = {
    resolved: [t("ticket.resolved"), CHIP_TONE.resolved],
    answered: [t("state.answered"), CHIP_TONE.resolved],
    sent: [t("status.withTeam"), CHIP_TONE.assigned],
    needsPerson: [t("state.needsPerson"), CHIP_TONE.waiting],
    withKhaga: [t("state.withKhaga"), CHIP_TONE.queue],
  }[state];
  return (
    <span data-testid="khaga-state-chip" data-state={state}
      className={cn("inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[12px] font-semibold whitespace-nowrap", tone)}>
      {label}
    </span>
  );
}

/**
 * One conversation as a button: the whole subject on up to two lines, one chip, its topic, and the time.
 * The preview line shows when the row is unread, waiting on the member, or showPreview asks for it.
 */
export function ConversationRow({ c, onOpen, showPreview = false, selected = false }: {
  c: SupportConversationView; onOpen: () => void; showPreview?: boolean; selected?: boolean;
}) {
  const t = useTranslations("KhagaSupport");
  const when = useWhen();
  const bucket = bucketOf(c);
  const preview = c.previewNotice ? t(`notice.${c.previewNotice}`) : c.preview ?? "";
  const withPreview = showPreview || c.unread || bucket === "waiting";
  return (
    <button type="button" onClick={onOpen} data-testid="khaga-conversation" data-bucket={bucket} aria-current={selected ? "true" : undefined}
      className={cn("hover:bg-muted/60 flex min-h-11 w-full items-start gap-3 rounded-2xl px-3 py-2.5 text-left transition-colors", FOCUS,
        selected && "bg-muted")}>
      <span className="bg-muted relative grid size-10 shrink-0 place-items-center rounded-full">
        {c.handedOff ? <UserRound className="text-muted-foreground size-5" /> : <KhagaIcon character="support" className="size-7" />}
        {c.unread && <span aria-label={t("unread")} className="ring-background absolute top-0 right-0 size-2.5 rounded-full bg-red-500 ring-2" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-start gap-2">
          <span title={c.subject} className={cn("line-clamp-2 min-w-0 flex-1 text-[14px] leading-snug break-words", c.unread ? "font-semibold" : "font-medium")}>
            {c.subject}
          </span>
          <span className="text-muted-foreground shrink-0 pt-0.5 text-[12px]">{when(c.lastMessageAt)}</span>
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
          <StateChip c={c} />
          {c.topic && <span className="text-muted-foreground">{t(`topic.${c.topic}`)}</span>}
        </span>
        {withPreview && (preview || c.authorName) && (
          <span className="text-muted-foreground mt-0.5 block truncate text-[12px]">
            {c.authorName ? `${c.authorName} · ` : ""}{preview}
          </span>
        )}
      </span>
    </button>
  );
}
