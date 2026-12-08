"use client";

// The /support page's details panel for one conversation, filled from the thread ThreadView already
// loaded (no second request): ticket, status chip, topic, who handles it, who started it, when, where it
// was raised from (its first page note), the member's rating, every page note and every file. A row with
// nothing to show is left out. On the member's own resolved thread it offers "Write a reply" (writing
// again reopens it; there is no separate reopen action).

import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { CARD, FOCUS, StateChip } from "@/components/support/conversation-row";
import { raisedFrom, threadFiles, threadNotes } from "@/components/support/support-buckets";
import { AnnotationCard, FileCard, Lightbox, useSupportFile } from "@/components/support/support-cards";
import type { SupportAttachmentView, SupportThread } from "@/components/support/support-api";

/** getSupportThread returns at most this many messages: with fewer, the first one is the start. */
const THREAD_LIMIT = 200;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 py-2">
      <dt className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">{label}</dt>
      <dd className="min-w-0 text-[13px] break-words">{children}</dd>
    </div>
  );
}

function Shot({ file }: { file: SupportAttachmentView }) {
  const src = useSupportFile(file.id);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => src && setOpen(true)} disabled={!src} aria-label={file.name} title={file.name}
        className={cn("bg-muted h-16 w-24 shrink-0 overflow-hidden rounded-lg ring-1 ring-black/[0.06] dark:ring-white/10", FOCUS)}>
        {/* eslint-disable-next-line @next/next/no-img-element -- a blob: URL read with the member's session */}
        {src && <img src={src} alt="" className="size-full object-cover" />}
      </button>
      {open && src && <Lightbox src={src} alt={file.name} onClose={() => setOpen(false)} />}
    </>
  );
}

export function TicketDetails({ thread, onReply }: { thread: SupportThread; onReply: () => void }) {
  const t = useTranslations("KhagaSupport");
  const format = useFormatter();
  const c = thread.conversation;
  const messages = thread.messages;
  const at = (iso: string) => format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" });
  const from = raisedFrom(messages);
  const notes = threadNotes(messages);
  // A note's screenshot already shows on its card.
  const onCards = new Set(notes.map((a) => a.screenshot_id).filter(Boolean));
  const files = threadFiles(messages).filter((f) => !onCards.has(f.id));
  const shots = files.filter((f) => f.kind === "screenshot");
  const plain = files.filter((f) => f.kind !== "screenshot");
  const started = messages.length > 0 && messages.length < THREAD_LIMIT ? messages[0].createdAt : null;
  const startedBy = c.own ? t("author.member") : c.authorName;
  // The test cases the thread's notes carry (stamped by the server after its check), each once.
  const testCases = [...new Map(notes.flatMap((a) => (a.test_case?.id ? [[a.test_case.id, a.test_case] as const] : []))).values()];

  return (
    <div data-support-area="support.details" data-support-redact="" data-testid="support-details" className="flex flex-col gap-3">
      <h2 className="text-[15px] font-semibold">{t("ticketDetails.title")}</h2>
      <dl className={cn(CARD, "divide-border/70 divide-y px-3 py-1")}>
        <Row label={t("ticketDetails.ticket")}>
          {c.ticketKey ? <span className="font-mono">{c.ticketKey}</span> : <span className="text-muted-foreground">{t("ticketDetails.noTicket")}</span>}
        </Row>
        <Row label={t("ticketDetails.status")}><StateChip c={c} /></Row>
        {c.topic && <Row label={t("ticketDetails.topic")}>{t(`topic.${c.topic}`)}</Row>}
        {c.assigneeName && <Row label={t("ticketDetails.handledBy")}>{c.assigneeName}</Row>}
        {startedBy && <Row label={t("ticketDetails.startedBy")}>{startedBy}</Row>}
        {started && <Row label={t("ticketDetails.started")}>{at(started)}</Row>}
        <Row label={t("ticketDetails.updated")}>{at(c.lastMessageAt)}</Row>
        {from && (
          <Row label={t("ticketDetails.raisedFrom")}>
            {from.crumbs.length > 0 && <span className="block">{from.crumbs.join(" › ")}</span>}
            <span className="text-muted-foreground block font-mono text-[12px] break-all">{from.path}</span>
          </Row>
        )}
        {testCases.length > 0 && (
          <Row label={t("ticketDetails.testCase")}>
            {testCases.map((tc) => (
              <span key={tc.id} data-testid="support-details-test-case" className="block">
                <span className="font-mono">{tc.id}</span>{tc.title ? ` · ${tc.title}` : ""}
              </span>
            ))}
          </Row>
        )}
        {c.csat && <Row label={t("ticketDetails.rating")}>{t(`csat.${c.csat}`)}</Row>}
      </dl>

      {notes.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">{t("ticketDetails.notes", { count: notes.length })}</h3>
          <ul className="flex flex-col gap-1.5">
            {notes.map((a, i) => <li key={a.id}><AnnotationCard a={a} index={i + 1} /></li>)}
          </ul>
        </section>
      )}

      {files.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">{t("ticketDetails.files", { count: files.length })}</h3>
          {shots.length > 0 && <div className="flex flex-wrap gap-1.5">{shots.map((f) => <Shot key={f.id} file={f} />)}</div>}
          {plain.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {plain.map((f) => <li key={f.id}><FileCard file={f} onDownloadFailed={() => toast.error(t("downloadFailed"))} /></li>)}
            </ul>
          )}
        </section>
      )}

      {c.own && c.status === "resolved" && (
        <div className="flex flex-col items-start gap-2">
          <p className="text-muted-foreground text-[12px]">{t("resolvedHint")}</p>
          <button type="button" onClick={onReply}
            className={cn("bg-primary text-primary-foreground hover:bg-primary/90 min-h-11 rounded-full px-4 text-[13px] font-semibold transition-colors", FOCUS)}>
            {t("ticketDetails.reply")}
          </button>
        </div>
      )}
    </div>
  );
}
