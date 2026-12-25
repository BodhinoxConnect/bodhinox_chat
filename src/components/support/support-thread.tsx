"use client";

// One Khaga Support conversation (ThreadView) and the help article view (ArticleView), with their parts:
// message bubbles, the team's status lines, the rating card and the "Talk to a person about" topics.
// The panel (khaga-support.tsx) shows them; the thread polls while it is open.

import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { ChevronLeft, BookOpen, Check, ChevronRight, CircleCheck, Info, Maximize2, ThumbsDown, ThumbsUp, UserRound, X } from "lucide-react";
import { toast } from "sonner";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { SUPPORT_FILE_LIMITS } from "@/lib/support/file-sniff";
import { SUPPORT_LIMITS, SUPPORT_TOPICS, type SupportTopic } from "@/lib/support/support-input";
import { cn } from "@/lib/utils";
import { notePath } from "./annotation-meta";
import { threadTopic } from "./note-send";
import {
  supportApi, SupportApiError, type HandoffPageView, type HelpArticleBody, type SupportConversationView, type SupportDraftView,
  type SupportMessageView, type SupportThread,
} from "./support-api";
import { AnnotationCard, FileCard } from "./support-cards";
import { SupportComposer, type ComposerSend } from "./support-composer";
import { CARD, FOCUS, TicketChip, useMessageTime } from "./conversation-row";
import { setSupport } from "./support-store";

export const POLL_MS = 8_000;
// Right after a hand-off: poll faster until the ticket number arrives, for at most this long.
const FAST_POLL_MS = 2_000;
const FAST_POLL_FOR = 30_000;
/** One message takes at most this many notes (the per-message file limit: one screenshot each). */
const NOTES_PER_MESSAGE = SUPPORT_FILE_LIMITS.filesPerMessage;

/** A saved page note; pending while it is still being saved (preview: the local screenshot). */
export type Note = SupportDraftView & { pending?: boolean; preview?: string };

/** Runs `fn` now and every `ms` while `active` and the tab is visible. */
export function usePoll(fn: () => void, ms: number, active: boolean) {
  const saved = useRef(fn);
  useEffect(() => { saved.current = fn; }, [fn]);
  useEffect(() => {
    if (!active) return;
    saved.current();
    const id = window.setInterval(() => { if (document.visibilityState === "visible") saved.current(); }, ms);
    return () => window.clearInterval(id);
  }, [active, ms]);
}

export const pageView = (pathname: string): HandoffPageView => ({
  path: notePath(pathname), viewport: `${window.innerWidth}x${window.innerHeight}`,
});

export function CloseButton({ onClose, light = false }: { onClose: () => void; light?: boolean }) {
  const t = useTranslations("KhagaSupport");
  return (
    <button type="button" onClick={onClose} aria-label={t("close")} title={t("close")}
      className={cn("grid size-9 shrink-0 place-items-center rounded-full transition-colors", FOCUS,
        light ? "hover:bg-black/5 dark:hover:bg-white/10" : "hover:bg-muted")}>
      <X className="size-5" />
    </button>
  );
}

/** Where "See all" and the expand button go; following one closes the panel. */
export function SupportPageLink({ href = "/support", className, children, ...rest }: {
  href?: string; className?: string; children: ReactNode; "aria-label"?: string; title?: string; "data-testid"?: string;
}) {
  return (
    <Link href={href} onClick={() => setSupport({ open: false })} className={cn(FOCUS, className)} {...rest}>{children}</Link>
  );
}

/** The expand button: opens the /support page (on one conversation when href names it). */
export function ExpandLink({ href = "/support", testId = "khaga-expand" }: { href?: string; testId?: string }) {
  const t = useTranslations("KhagaSupport");
  return (
    <SupportPageLink href={href} aria-label={t("expand")} title={t("expand")} data-testid={testId}
      className="hover:bg-muted grid size-9 shrink-0 place-items-center rounded-full transition-colors">
      <Maximize2 className="size-[18px]" />
    </SupportPageLink>
  );
}

const SYSTEM_EVENTS = new Set(["ticket_queued", "ticket_assigned", "ticket_reassigned", "ticket_pending", "ticket_solved", "ticket_closed"]);
const NAMED_EVENTS = new Set(["ticket_assigned", "ticket_reassigned"]);

/** A status line from the support team's side, centred in the thread (plan §12.5). */
export function SystemLine({ m, ticketKey }: { m: SupportMessageView; ticketKey: string | null }) {
  const t = useTranslations("KhagaSupport");
  const event = m.systemEvent ?? "";
  // The server writes the line in English too; it is the fallback for anything not translated here.
  const translated = SYSTEM_EVENTS.has(event) && (!NAMED_EVENTS.has(event) || m.staffName)
    ? t(`system.${event}`, { key: ticketKey ?? "", name: m.staffName ?? "" })
    : null;
  return (
    <li data-testid="khaga-message-system" className="text-muted-foreground mx-auto max-w-[92%] self-center text-center text-[12px] leading-snug">
      {translated ?? m.body}
    </li>
  );
}

function MessageBubble({ m, onArticle }: { m: SupportMessageView; onArticle: (id: string) => void }) {
  const t = useTranslations("KhagaSupport");
  const time = useMessageTime();
  const member = m.author === "member";
  const hasBody = !!(m.notice || m.body);
  return (
    <li className={cn("flex max-w-[88%] flex-col gap-1", member ? "items-end self-end" : "items-start self-start")} data-testid={`khaga-message-${m.author}`}>
      {!member && (
        <span className="text-muted-foreground flex items-center gap-1.5 text-[12px]">
          {m.author === "khaga" ? <KhagaIcon character="support" className="size-4" /> : <UserRound className="size-3.5" />}
          {m.author === "staff" && m.staffName ? t("author.staffNamed", { name: m.staffName }) : t(`author.${m.author === "staff" ? "staff" : "khaga"}`)}
          <time dateTime={m.createdAt} className="tabular-nums">{time(m.createdAt)}</time>
        </span>
      )}
      {member && <time dateTime={m.createdAt} className="text-muted-foreground px-1 text-[12px] tabular-nums">{time(m.createdAt)}</time>}
      {hasBody && (
        <p className={cn("rounded-[20px] px-3.5 py-2 text-[14px] leading-snug whitespace-pre-line break-words",
          member ? "bg-primary text-primary-foreground rounded-br-md" : "bg-muted rounded-bl-md")}>
          {m.notice ? t(`notice.${m.notice}`) : m.body}
        </p>
      )}
      {m.annotations && m.annotations.length > 0 && (
        <ul className="flex w-full min-w-[240px] flex-col gap-1.5" aria-label={t("attachedNotes", { count: m.annotations.length })}>
          {m.annotations.map((a, i) => <li key={a.id}><AnnotationCard a={a} index={i + 1} /></li>)}
        </ul>
      )}
      {m.attachments.filter((f) => f.kind === "file").length > 0 && (
        <ul className="flex w-full min-w-[220px] flex-col gap-1.5" aria-label={t("filesLabel")}>
          {m.attachments.filter((f) => f.kind === "file").map((f) => (
            <li key={f.id}><FileCard file={f} onDownloadFailed={() => toast.error(t("downloadFailed"))} /></li>
          ))}
        </ul>
      )}
      {m.articles.length > 0 && (
        <ul className="flex w-full flex-col gap-1" aria-label={t("articles")}>
          {m.articles.map((a) => (
            <li key={a.id}>
              <button type="button" onClick={() => onArticle(a.id)}
                className={cn("bg-card hover:bg-muted/60 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[12px] font-medium ring-1 ring-black/[0.06] dark:ring-white/10", FOCUS)}>
                <BookOpen className="text-primary size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{a.title}</span>
                <ChevronRight className="text-muted-foreground size-3.5 shrink-0" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** "How was the help you got?" on a solved ticket: Good or Bad and an optional comment. */
export function CsatCard({ conversation, onRate }: {
  conversation: Pick<SupportConversationView, "csat" | "ticketStatus" | "own">;
  onRate: (rating: "good" | "bad", comment: string | null) => Promise<boolean>;
}) {
  const t = useTranslations("KhagaSupport");
  const [rating, setRating] = useState<"good" | "bad" | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  if (conversation.csat) {
    return (
      <p data-testid="khaga-csat-done" className="text-muted-foreground mx-auto text-center text-[12px]">
        {t(`csat.thanks.${conversation.csat}`)}
      </p>
    );
  }
  if (!conversation.own || conversation.ticketStatus !== "solved") return null;
  const submit = async () => {
    if (!rating || busy) return;
    setBusy(true);
    const ok = await onRate(rating, comment.trim() || null);
    setBusy(false);
    if (!ok) toast.error(t("csat.failed"));
  };
  return (
    <div data-testid="khaga-csat" className={cn(CARD, "mx-auto w-full p-3")}>
      <p className="text-[13px] font-semibold">{t("csat.title")}</p>
      <div className="mt-2 grid grid-cols-2 gap-2" role="radiogroup" aria-label={t("csat.title")}>
        {(["good", "bad"] as const).map((r) => {
          const Icon = r === "good" ? ThumbsUp : ThumbsDown;
          return (
            <button key={r} type="button" role="radio" aria-checked={rating === r} onClick={() => setRating(r)}
              className={cn("flex h-9 items-center justify-center gap-1.5 rounded-xl text-[13px] font-medium ring-1 transition-colors", FOCUS,
                rating === r ? "bg-primary text-primary-foreground ring-primary" : "bg-muted ring-transparent hover:bg-muted/70")}>
              <Icon className="size-4" />{t(`csat.${r}`)}
            </button>
          );
        })}
      </div>
      {rating && (
        <>
          <textarea rows={2} value={comment} maxLength={SUPPORT_LIMITS.csatComment} onChange={(e) => setComment(e.target.value)}
            placeholder={t("csat.commentPlaceholder")} aria-label={t("csat.commentLabel")}
            className={cn("bg-muted placeholder:text-muted-foreground mt-2 block w-full resize-none rounded-xl px-3 py-2 text-[13px] leading-snug", FOCUS)} />
          <button type="button" onClick={submit} disabled={busy}
            className={cn("bg-primary text-primary-foreground hover:bg-primary/90 mt-2 h-9 w-full rounded-xl text-[13px] font-semibold disabled:opacity-50", FOCUS)}>
            {t("csat.submit")}
          </button>
        </>
      )}
    </div>
  );
}

/** "Talk to a person about": the four topics as chips, shown at once; one tap hands the chat off. */
export function TopicPicker({ busy, onPick }: { busy: boolean; onPick: (topic: SupportTopic) => void }) {
  const t = useTranslations("KhagaSupport");
  return (
    <div data-testid="khaga-topic" className={cn(CARD, "p-3")}>
      <p className="flex items-center gap-1.5 text-[13px] font-semibold"><UserRound className="size-4" />{t("topic.title")}</p>
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        {SUPPORT_TOPICS.map((topic) => (
          <button key={topic} type="button" disabled={busy} onClick={() => onPick(topic)}
            className={cn("bg-muted hover:bg-muted/70 h-9 rounded-xl px-2 text-[12px] font-medium disabled:opacity-50", FOCUS)}>
            {t(`topic.${topic}`)}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * One conversation. variant "panel" (the default) is the panel's; "page" is the /support page's thread
 * column: no Close or expand button, Back only on small screens, the subject on up to two lines, and a
 * Details button below xl. onThread hands the loaded thread to the page's details panel; composerRef wraps
 * the composer so "Write a reply" can focus it; onMissing reports a thread that answered 404.
 */
export function ThreadView({ id, initial, notes, onClose, onBack, onCreated, onSentNotes, onArticle, onSeen, variant = "panel", onDetails, onThread,
  composerRef, onMissing }: {
  id: string | null; initial?: SupportThread; notes: Note[]; onClose: () => void; onBack: () => void;
  onCreated: (id: string, thread: SupportThread) => void;
  onSentNotes: (ids: string[]) => void; onArticle: (id: string) => void; onSeen: () => void;
  variant?: "panel" | "page"; onDetails?: () => void; onThread?: (thread: SupportThread | null) => void;
  composerRef?: RefObject<HTMLDivElement | null>;
  /** The thread answered 404 (gone, or not the viewer's to see). */
  onMissing?: () => void;
}) {
  const page = variant === "page";
  const t = useTranslations("KhagaSupport");
  const pathname = usePathname();
  const [thread, setThread] = useState<SupportThread | null>(initial ?? null);
  const [loadError, setLoadError] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // For the first 30 s in this view, a handed-off thread without its ticket number polls faster.
  const [fastWindow, setFastWindow] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setFastWindow(false), FAST_POLL_FOR);
    return () => window.clearTimeout(timer);
  }, []);
  // One id per message being written, so a retried send after a lost answer lands once.
  const clientRef = useRef<string>(crypto.randomUUID());
  const endRef = useRef<HTMLDivElement>(null);

  const accept = useCallback((next: SupportThread) => {
    setThread(next);
    setLoadError(false);
    if (next.conversation.unread) {
      supportApi.seen(next.conversation.id).then((r) => { setThread(r.thread); onSeen(); }, () => undefined);
    }
  }, [onSeen]);

  const refresh = useCallback(() => {
    if (!id) return;
    supportApi.thread(id).then(accept, (e) => {
      setLoadError(true);
      if (e instanceof SupportApiError && e.status === 404) onMissing?.();
    });
  }, [id, accept, onMissing]);
  const creatingTicket = fastWindow && thread?.conversation.handedOff === true && !thread.conversation.ticketKey;
  usePoll(refresh, creatingTicket ? FAST_POLL_MS : POLL_MS, id !== null);

  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [thread?.messages.length, sending, thread?.conversation.ticketStatus]);
  useEffect(() => { onThread?.(thread); }, [thread, onThread]);

  const conversation = thread?.conversation ?? null;
  const own = id === null || conversation?.own === true;
  const status = conversation?.status ?? "bot";

  async function send(m: ComposerSend): Promise<boolean> {
    if (sending) return false;
    // One message takes at most 5 notes (one screenshot each); the rest stay for the next.
    const draftIds = m.attachNotes ? notes.slice(0, NOTES_PER_MESSAGE).map((n) => n.id) : [];
    setSending(m.text);
    setError(null);
    try {
      const body = { message: m.text, attachmentIds: m.attachmentIds, draftIds, clientRef: clientRef.current };
      if (id === null) {
        const r = await supportApi.start(body);
        clientRef.current = crypto.randomUUID();
        if (draftIds.length) onSentNotes(draftIds);
        onCreated(r.id, r.thread);
      } else {
        const r = await supportApi.send(id, body);
        clientRef.current = crypto.randomUUID();
        if (draftIds.length) onSentNotes(draftIds);
        setThread(r.thread);
      }
      return true;
    } catch (e) {
      // The text, files and their id stay, so sending again cannot post it twice.
      const code = e instanceof SupportApiError ? e.code : "failed";
      setError(t.has(`sendErrors.${code}`) ? t(`sendErrors.${code}`) : t("sendFailed"));
      return false;
    } finally {
      setSending(null);
    }
  }

  async function act(run: () => Promise<{ thread: SupportThread }>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setThread((await run()).thread);
    } catch {
      setError(t("actionFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function rate(rating: "good" | "bad", comment: string | null): Promise<boolean> {
    if (!id) return false;
    try {
      setThread((await supportApi.rate(id, rating, comment)).thread);
      return true;
    } catch {
      return false;
    }
  }

  const messages = thread?.messages ?? [];
  const hasKhagaAnswer = messages.some((m) => m.author === "khaga");
  // A thread that carries page notes knows its topic: "Talk to a person" needs no picker.
  const knownTopic = threadTopic(messages);
  const handoffPage = () => pageView(pathname);
  const last = messages.at(-1);
  // Khaga gave an answer (not "I could not find this"): ask whether it settled the question.
  const askSolved = last?.author === "khaga" && !last.notice;
  // The member is waiting for the team: say when a reply usually comes.
  const awaitingTeam = conversation?.handedOff === true && status !== "resolved" && conversation.ticketStatus !== "pending" && last?.author !== "staff";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="border-border/70 flex shrink-0 items-center gap-1.5 border-b px-2 py-2">
        <button type="button" onClick={onBack} aria-label={t("back")} title={t("back")}
          className={cn("hover:bg-muted grid size-9 shrink-0 place-items-center rounded-full", FOCUS, page && "lg:hidden")}>
          <ChevronLeft className="size-5" />
        </button>
        <span className={cn("min-w-0 flex-1", page && "lg:pl-2")}>
          <span title={conversation?.subject} className={cn("block text-[14px] font-semibold", page ? "line-clamp-2 break-words" : "truncate")}>
            {conversation?.subject ?? t("newConversation")}
          </span>
          <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-[12px]">
            {conversation?.ticketKey ? <TicketChip c={conversation} />
              : <span className="truncate">{conversation?.handedOff ? t("teamReplies") : t("khagaReplies")}</span>}
          </span>
        </span>
        {conversation && own && status !== "resolved" && (
          <button type="button" onClick={() => act(() => supportApi.resolve(conversation.id))} disabled={busy}
            aria-label={t("resolve")} title={t("resolve")}
            className={cn("text-muted-foreground hover:bg-muted hover:text-foreground shrink-0 rounded-full text-[12px] font-medium disabled:opacity-50", FOCUS,
              page ? "px-2.5 py-1" : "grid size-9 place-items-center")}>
            {/* The panel is narrow: a tick there, so the subject keeps its room. */}
            {page ? t("resolve") : <CircleCheck className="size-[18px]" />}
          </button>
        )}
        {page ? (
          conversation && onDetails && (
            <button type="button" onClick={onDetails} data-testid="support-details-open"
              className={cn("hover:bg-muted flex h-9 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium xl:hidden", FOCUS)}>
              <Info className="size-4" />{t("ticketDetails.title")}
            </button>
          )
        ) : (
          <>
            {id !== null && <ExpandLink href={`/support?c=${id}`} testId="khaga-thread-expand" />}
            <CloseButton onClose={onClose} />
          </>
        )}
      </header>

      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {loadError && !thread ? (
          <p role="alert" className="text-muted-foreground p-6 text-center text-[13px]">{t("loadFailed")}</p>
        ) : id !== null && !thread ? (
          <p role="status" className="text-muted-foreground p-6 text-center text-[13px]">{t("loading")}</p>
        ) : (
          <ol className="flex flex-col gap-3" data-testid="khaga-thread">
            {id === null && (
              <li className="flex max-w-[88%] flex-col items-start gap-1 self-start">
                <span className="text-muted-foreground flex items-center gap-1.5 text-[12px]"><KhagaIcon character="support" className="size-4" />{t("author.khaga")}</span>
                <p className="bg-muted rounded-[20px] rounded-bl-md px-3.5 py-2 text-[14px] leading-snug">{t("intro")}</p>
              </li>
            )}
            {messages.map((m) => (m.author === "system"
              ? <SystemLine key={m.id} m={m} ticketKey={conversation?.ticketKey ?? null} />
              : <MessageBubble key={m.id} m={m} onArticle={onArticle} />))}
            {sending && (
              <>
                <li className="bg-primary/70 text-primary-foreground max-w-[88%] self-end rounded-[20px] rounded-br-md px-3.5 py-2 text-[14px] leading-snug whitespace-pre-line break-words">{sending}</li>
                {status === "bot" && (
                  <li role="status" className="text-muted-foreground flex items-center gap-2 self-start text-[12px]">
                    <KhagaIcon character="support" className="size-5" activity="thinking" />{t("thinking")}
                  </li>
                )}
              </>
            )}
            {creatingTicket && (
              <li role="status" data-testid="khaga-ticket-creating" className="text-muted-foreground mx-auto self-center text-center text-[12px]">
                {t("ticketCreating")}
              </li>
            )}
            {conversation && <li className="flex"><CsatCard conversation={conversation} onRate={rate} /></li>}
            <div ref={endRef} />
          </ol>
        )}
      </div>

      {own && conversation && status === "bot" && !sending && (hasKhagaAnswer || knownTopic) && (
        <div className="shrink-0 space-y-2 px-4 pb-2">
          {askSolved && (
            <div data-testid="khaga-solved" className="flex items-center gap-2 px-1">
              <p className="min-w-0 flex-1 text-[13px] font-medium">{t("solved.ask")}</p>
              <button type="button" onClick={() => act(() => supportApi.resolve(conversation.id))} disabled={busy}
                className={cn("bg-primary/10 text-primary hover:bg-primary/15 flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-semibold disabled:opacity-50", FOCUS)}>
                <Check className="size-4" />{t("solved.yes")}
              </button>
            </div>
          )}
          {knownTopic ? (
            <button type="button" onClick={() => act(() => supportApi.handoff(conversation.id, knownTopic, handoffPage()))} disabled={busy}
              data-testid="khaga-handoff"
              className={cn("bg-card hover:bg-muted/60 flex w-full items-center justify-center gap-2 rounded-full py-2 text-[13px] font-semibold ring-1 ring-black/[0.08] disabled:opacity-50 dark:ring-white/15", FOCUS)}>
              <UserRound className="size-4" />{t("handoff")}
            </button>
          ) : (
            <TopicPicker busy={busy} onPick={(topic) => act(() => supportApi.handoff(conversation.id, topic, handoffPage()))} />
          )}
        </div>
      )}
      {awaitingTeam && <p data-testid="khaga-reply-time" className="text-muted-foreground shrink-0 px-4 pb-2 text-center text-[12px]">{t("replyTime")}</p>}
      {conversation && status === "resolved" && own && (
        <p className="text-muted-foreground shrink-0 px-4 pb-2 text-center text-[12px]">{t("resolvedHint")}</p>
      )}
      {error && <p role="alert" className="text-destructive shrink-0 px-4 pb-2 text-[12px]">{error}</p>}

      {own ? (
        <div ref={composerRef} className="contents">
          <SupportComposer
            placeholder={status === "bot" ? t("placeholderKhaga") : t("placeholderTeam")}
            notes={Math.min(notes.length, NOTES_PER_MESSAGE)}
            defaultAttachNotes={false}
            sending={!!sending}
            onSend={send}
          />
        </div>
      ) : (
        <p className="text-muted-foreground border-border/70 shrink-0 border-t p-3 text-center text-[12px]">{t("teammateThread")}</p>
      )}
    </div>
  );
}

/** The article's plain text (help-parse.ts): "- " and "1. " lines hang beside their mark, a short line between blanks is a heading. */
function ArticleText({ body }: { body: string }) {
  const lines = body.split("\n");
  return (
    <div className="mt-3 text-[14px] leading-relaxed">
      {lines.map((line, i) => {
        const item = /^\s*(-|\d+\.)\s+(.*)$/.exec(line);
        if (item) {
          return (
            <p key={i} className="mt-1 flex gap-2">
              <span className="text-muted-foreground min-w-4 shrink-0 text-end tabular-nums">{item[1] === "-" ? "•" : item[1]}</span>
              <span className="min-w-0 flex-1">{item[2]}</span>
            </p>
          );
        }
        if (!line.trim()) return null;
        const heading = line.length < 70 && !/[.:!?,]$/.test(line) && !lines[i - 1]?.trim() && lines[i + 1] === "";
        return heading ? <h3 key={i} className="mt-4 font-semibold">{line}</h3> : <p key={i} className="mt-2">{line}</p>;
      })}
    </div>
  );
}

export function ArticleView({ id, onBack, onClose, onAsk }: { id: string; onBack: () => void; onClose: () => void; onAsk: () => void }) {
  const t = useTranslations("KhagaSupport");
  const [article, setArticle] = useState<HelpArticleBody | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    supportApi.article(id).then((r) => { if (live) setArticle(r.article); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [id]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="border-border/70 flex shrink-0 items-center gap-1.5 border-b px-2 py-2">
        <button type="button" onClick={onBack} aria-label={t("back")} title={t("back")}
          className={cn("hover:bg-muted grid size-9 place-items-center rounded-full", FOCUS)}>
          <ChevronLeft className="size-5" />
        </button>
        <span className="text-muted-foreground min-w-0 flex-1 truncate text-[12px]">{article?.guide ?? t("help")}</span>
        <CloseButton onClose={onClose} />
      </header>
      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {failed ? <p role="alert" className="text-muted-foreground text-[13px]">{t("loadFailed")}</p>
          : !article ? <p role="status" className="text-muted-foreground text-[13px]">{t("loading")}</p>
          : (
            <article>
              <h2 className="text-[20px] leading-tight font-semibold tracking-tight">{article.title}</h2>
              <ArticleText body={article.body} />
            </article>
          )}
      </div>
      <div className="border-border/70 shrink-0 border-t p-3">
        <button type="button" onClick={onAsk}
          className={cn("bg-muted hover:bg-muted/70 flex h-10 w-full items-center justify-center gap-2 rounded-full text-[13px] font-semibold", FOCUS)}>
          {t("stillNeedHelp")}
        </button>
      </div>
    </div>
  );
}
