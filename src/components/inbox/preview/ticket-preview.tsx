"use client";

// P4 UI preview (System B): support tickets on a chat (subject, status, priority, type, solve-by time).
// Sample data kept in memory only; System A adds a tickets table (account_id, conversation, contact,
// number per workspace) and routes. Not Khaga Support (that is Bodhinox's own help desk for workspaces).

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Check, ChevronsUpDown, RotateCcw, Ticket } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { PreviewPill } from "@/components/preview/preview-kit";
import { useFormatter } from "@/lib/format/use-formatter";
import { PanelIcon } from "../panel-icon";
import { cn } from "@/lib/utils";

const STATUS_DOT = { open: "bg-green-500", waiting: "bg-amber-500", solved: "bg-muted-foreground" } as const;
const PRIORITY_DOT = { low: "bg-muted-foreground", normal: "bg-blue-500", high: "bg-amber-500", urgent: "bg-red-500" } as const;
/** Hours to solve a ticket, by priority: sample targets. */
const SOLVE_HOURS = { low: 72, normal: 24, high: 8, urgent: 4 } as const;
const KINDS = ["question", "complaint", "return", "delivery"] as const;
type Status = keyof typeof STATUS_DOT;
type Priority = keyof typeof PRIORITY_DOT;
type Kind = (typeof KINDS)[number];
interface SampleTicket { number: number; subject: string; status: Status; priority: Priority; kind: Kind; openedAt: number; solvedAt: number | null }

// P4 UI preview: one sample ticket per chat, kept until the page reloads.
const tickets = new Map<string, SampleTicket>();

/** One row of the ticket card: the name on the left, the choice on the right as a menu. */
function ChoiceRow<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: string; dot?: string }[]; onChange: (value: T) => void;
}) {
  const current = options.find((o) => o.value === value);
  const dot = (tone?: string) => tone && <span aria-hidden className={cn("size-2 shrink-0 rounded-full", tone)} />;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={`${label}: ${current?.label}`}
        className="flex min-h-10 w-full items-center gap-2 px-3 text-[13px] outline-none transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset data-popup-open:bg-muted/60 pointer-coarse:min-h-11">
        <span className="flex-1 text-start text-muted-foreground">{label}</span>
        {dot(current?.dot)}
        <span className="font-medium">{current?.label}</span>
        <ChevronsUpDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
          {options.map((o) => <DropdownMenuRadioItem key={o.value} value={o.value}>{dot(o.dot)}{o.label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Give it `key={chatKey}`: each chat has its own ticket. */
export function TicketSection({ chatKey, summaryClass }: { chatKey: string; summaryClass: string }) {
  const t = useTranslations("P4Preview.inbox.ticket");
  const format = useFormatter();
  const [ticket, setTicket] = useState<SampleTicket | null>(() => tickets.get(chatKey) ?? null);
  const [open, setOpen] = useState(false);
  const save = (next: SampleTicket) => { tickets.set(chatKey, next); setTicket(next); };
  const setStatus = (status: Status) => ticket && save({ ...ticket, status, solvedAt: status === "solved" ? Date.now() : null });
  const when = (ms: number) => format.dateTime(new Date(ms), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const solved = ticket?.status === "solved";
  return (
    <details data-panel-section="ticket" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className={summaryClass}>
        <PanelIcon icon={Ticket} tone="violet" />
        <h3>{t("title")}</h3>
        <PreviewPill />
        <span className="flex-1" />
        {ticket && (
          <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <span role="img" aria-label={t(`status.${ticket.status}`)} title={t(`status.${ticket.status}`)} className={cn("size-2 rounded-full", STATUS_DOT[ticket.status])} />
            #{ticket.number}
          </span>
        )}
      </summary>
      <div className="space-y-2.5 pt-1 pb-2">
        {!ticket ? (
          <>
            <p className="text-[13px] leading-5 text-muted-foreground">{t("intro")}</p>
            <Button variant="outline" className="w-full" onClick={() => save({
              number: 1043 + tickets.size, subject: "", status: "open", priority: "normal", kind: "question", openedAt: Date.now(), solvedAt: null,
            })}>
              {t("open")}
            </Button>
          </>
        ) : (
          <>
            <div className="divide-y divide-border/70 overflow-hidden rounded-xl bg-card ring-1 ring-border/80">
              <input value={ticket.subject} onChange={(e) => save({ ...ticket, subject: e.target.value })} maxLength={120}
                aria-label={t("subject")} placeholder={t("subjectPlaceholder")}
                className="block h-10 w-full bg-transparent px-3 text-[13px] font-medium outline-none placeholder:font-normal placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset pointer-coarse:h-11 pointer-coarse:text-base" />
              <ChoiceRow label={t("statusLabel")} value={ticket.status} onChange={setStatus}
                options={(Object.keys(STATUS_DOT) as Status[]).map((s) => ({ value: s, label: t(`status.${s}`), dot: STATUS_DOT[s] }))} />
              <ChoiceRow label={t("priorityLabel")} value={ticket.priority} onChange={(priority) => save({ ...ticket, priority })}
                options={(Object.keys(PRIORITY_DOT) as Priority[]).map((p) => ({ value: p, label: t(`priority.${p}`), dot: PRIORITY_DOT[p] }))} />
              <ChoiceRow label={t("kindLabel")} value={ticket.kind} onChange={(kind) => save({ ...ticket, kind })}
                options={KINDS.map((k) => ({ value: k, label: t(`kind.${k}`) }))} />
              <p className="flex min-h-10 items-center justify-between gap-2 px-3 text-[13px]">
                <span className="text-muted-foreground">{t(solved ? "solvedOn" : "solveBy")}</span>
                <span className="font-medium">{when(ticket.solvedAt ?? ticket.openedAt + SOLVE_HOURS[ticket.priority] * 3_600_000)}</span>
              </p>
            </div>
            <Button variant={solved ? "outline" : "default"} className="w-full" onClick={() => setStatus(solved ? "open" : "solved")}>
              {solved ? <RotateCcw aria-hidden /> : <Check aria-hidden />}
              {t(solved ? "reopen" : "markSolved")}
            </Button>
          </>
        )}
        <p className="text-xs text-muted-foreground">{t("notSaved")}</p>
      </div>
    </details>
  );
}
