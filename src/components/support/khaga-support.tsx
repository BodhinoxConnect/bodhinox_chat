"use client";

// Khaga Support: the in-product support messenger. "Support" in the sidebar, below Settings
// (support-button.tsx), opens a panel beside it (360 wide, at most 520 tall; full screen on a phone)
// with two tabs. Home is only as tall as its content and does not scroll:
//   Home      a greeting, the member's latest support conversation, "Ask a question" (Khaga Support
//             answers from the Bodhinox help first, then the team), the member's saved page notes with
//             their own Send, "Search for help" over the help articles, and "Annotate this page".
//   Messages  the member's support conversations; each opens its chat.
// In a plain chat, "Talk to a person about" shows four topic chips at once (the topic picks the support
// queue); one tap turns the chat into a ticket for the Bodhinox support team. A thread that carries page
// notes already knows its topic, so it shows one "Talk to a person" button.
// The header then shows the ticket (CS-0042 · In queue / Assigned / Waiting on you / Resolved), the
// team's status lines appear in the thread, and a solved ticket asks for a rating.
// The panel polls while it is open (no realtime channel); the Support row's badge shows unseen replies.
// A support_update notification links to ?support=<conversation id>, which opens the panel on that chat.
// On desktop, opening Support sends the small 3D Khaga orb (khaga-sun-3d.tsx) flying from the sidebar's
// Support row to the bottom-right corner, and the panel opens just above him. He arrives in a random
// mood (happy, angry, funny, lovely or shining) and each click on him spins him into another one;
// right-clicking him closes Support, and he flies back home to the row.
//
// Annotate turns the page into a picker: hover outlines an element, click pins a note to it with a
// masked screenshot (screenshot.ts) the member sees before saving. The note card has three tabs, Bug |
// Feature | Question: a bug asks what's wrong, what they expected and what happened instead; a feature or
// a question asks one thing (note-report.tsx). Notes are saved on the server as the member's private
// drafts (plan §8) until a message takes them. A note names its element only by { tag, role, safe label }
// (annotation-meta.ts), never by customer content. It also says where the element is (location.ts:
// breadcrumb, area, source files, route, page state) and the error codes of the last 5 minutes
// (support-errors.ts). The annotate bar (annotate-pill.tsx) can be dragged anywhere and has Send: the
// notes become the message, with no retyping (note-send.ts). Bug and feature notes go straight to the
// team as a ticket; questions go to Khaga first. A message takes at most 5 notes; more go as several
// messages to the same ticket. After a hand-off the thread polls faster for up to 30 s until the ticket
// number arrives ("Creating your ticket…").

import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useFormatter, useNow, useTranslations } from "next-intl";
import {
  ArrowLeft, BookOpen, Check, ChevronRight, Copy, Home, Loader2, MessageSquareText, MousePointerClick, Send, ThumbsDown, ThumbsUp,
  Trash2, UserRound, X,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { SUPPORT_FILE_LIMITS } from "@/lib/support/file-sniff";
import { SUPPORT_LIMITS, SUPPORT_TOPICS, type SupportTopic } from "@/lib/support/support-input";
import { cn } from "@/lib/utils";
import { openSupportThread, setSupport, useSupport } from "./support-store";
import { buildReport, describeElement, findElement, notePath, rectOf, selectorFor, viewportNow } from "./annotation-meta";
import { captureLocation, pageNow, type CapturedLocation } from "./location";
import { recentErrors, startSupportErrors } from "./support-errors";
import { NoteKindPicker, NoteReportFields, emptyReport, reportOf, reportBlocked, type ReportDraft } from "./note-report";
import { NoteSendError, notesRoute, sendNotes, threadTopic, type NotesRoute } from "./note-send";
import { AnnotatePill } from "./annotate-pill";
import { captureElement, type Screenshot } from "./screenshot";
import {
  supportApi, SupportApiError, type HandoffPageView, type HelpArticleBody, type HelpResult, type SupportConversationView, type SupportDraftView,
  type SupportMessageView, type SupportThread,
} from "./support-api";
import { AnnotationCard, ElementChip, FileCard, Lightbox, useSupportFile } from "./support-cards";
import { SupportComposer, type ComposerSend } from "./support-composer";
import { ticketChip } from "./support-files";
import { KhagaSun3D, type KhagaMood } from "./khaga-sun-3d";
import { ORB, flyHome, flyIn, orbAnchor, prefersReducedMotion } from "./khaga-flight";
import { nextMood, useKhagaReactions } from "./khaga-reactions";

// Everything Khaga Support draws carries this, so the picker never picks itself and screenshots leave it out.
const OWN = "data-khaga-support";
const POLL_MS = 8_000;
// Right after a hand-off: poll faster until the ticket number arrives, for at most this long.
const FAST_POLL_MS = 2_000;
const FAST_POLL_FOR = 30_000;
/** One message takes at most this many notes (the per-message file limit: one screenshot each). */
const NOTES_PER_MESSAGE = SUPPORT_FILE_LIMITS.filesPerMessage;
const MAX_NOTES = SUPPORT_FILE_LIMITS.drafts;
/** At most 520 px tall, and never past the top of the window. */
const panelH = (a: { bottom: number }) => `min(520px, calc(100dvh - ${a.bottom + 16}px))`;
const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

type Box = { top: number; left: number; width: number; height: number };
const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { top: r.top, left: r.left, width: r.width, height: r.height };
};

type View =
  | { kind: "home" }
  | { kind: "messages" }
  // initial: the thread a first send just created, shown at once instead of loading it again.
  | { kind: "thread"; id: string | null; initial?: SupportThread }
  | { kind: "article"; id: string; back: View };

/** A saved page note; pending while it is still being saved (preview: the local screenshot). */
type Note = SupportDraftView & { pending?: boolean; preview?: string };

/** Runs `fn` now and every `ms` while `active` and the tab is visible. */
function usePoll(fn: () => void, ms: number, active: boolean) {
  const saved = useRef(fn);
  useEffect(() => { saved.current = fn; }, [fn]);
  useEffect(() => {
    if (!active) return;
    saved.current();
    const id = window.setInterval(() => { if (document.visibilityState === "visible") saved.current(); }, ms);
    return () => window.clearInterval(id);
  }, [active, ms]);
}

/** The member's saved page notes (server drafts), with optimistic add and remove. */
function useNotes(enabled: boolean) {
  const t = useTranslations("KhagaSupport");
  const [notes, setNotes] = useState<Note[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    supportApi.drafts().then((r) => {
      if (live) setNotes((prev) => [...r.drafts, ...prev.filter((n) => n.pending)]);
    }, () => { /* the list starts empty */ });
    return () => { live = false; };
  }, [enabled]);

  const add = useCallback((draft: Omit<SupportDraftView, "id" | "screenshotId" | "createdAt" | "updatedAt">, shot: Screenshot | null) => {
    const id = `local-${crypto.randomUUID()}`;
    const preview = shot ? URL.createObjectURL(shot.blob) : undefined;
    setNotes((prev) => [...prev, { ...draft, id, screenshotId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), pending: true, preview }]);
    let screenshotId: string | null = null;
    (async () => {
      if (shot) {
        try {
          screenshotId = (await supportApi.upload(shot.blob, "screenshot.webp", "screenshot")).attachment.id;
        } catch (error) {
          // Without file storage the note still matters: keep it, without the picture.
          if (!(error instanceof SupportApiError && error.code === "storage_unavailable")) throw error;
          toast.message(t("screenshotNotSaved"));
        }
      }
      const { details, ...note } = draft;
      const saved = (await supportApi.addDraft({ ...note, ...details, screenshotId })).draft;
      setNotes((prev) => prev.map((n) => (n.id === id ? { ...saved, preview: saved.screenshotId ? preview : undefined } : n)));
    })().catch(() => {
      if (screenshotId) supportApi.removeFile(screenshotId).catch(() => undefined);
      setNotes((prev) => prev.filter((n) => n.id !== id));
      toast.error(t("noteSaveFailed"));
    });
  }, [t]);

  const remove = useCallback((ids: string[], server = true) => {
    const gone = new Set(ids);
    setNotes((prev) => prev.filter((n) => !gone.has(n.id)));
    if (!server) return;
    for (const id of ids) {
      supportApi.removeDraft(id).catch(() => {
        toast.error(t("noteRemoveFailed"));
        supportApi.drafts().then((r) => setNotes(r.drafts), () => undefined);
      });
    }
  }, [t]);

  // The server's list is the truth (after a send it refused): keep only notes still being saved.
  const reload = useCallback(() => {
    supportApi.drafts().then((r) => setNotes((prev) => [...r.drafts, ...prev.filter((n) => n.pending)]), () => undefined);
  }, []);

  return { notes, add, remove, reload };
}

const pageView = (pathname: string): HandoffPageView => ({
  path: notePath(pathname), viewport: `${window.innerWidth}x${window.innerHeight}`,
});

type NoteSendState = { state: "idle" | "sending" | "error"; error: string | null };

export function KhagaSupport() {
  const t = useTranslations("KhagaSupport");
  const pathname = usePathname();
  const { user, accountRole } = useAuth();
  const { open, enabled, thread } = useSupport();
  // Error codes are recorded from the first render, so a note can show what failed just before it.
  useEffect(() => { startSupportErrors(); }, []);
  const { notes, add: addNote, remove: removeNotes, reload: reloadNotes } = useNotes(enabled === true);
  const setOpen = useCallback((value: boolean) => setSupport({ open: value }), []);
  const [annotating, setAnnotating] = useState(false);
  const [view, setView] = useState<View>({ kind: "home" });
  const [unread, setUnread] = useState(0);
  const [list, setList] = useState<SupportConversationView[] | null>(null);
  const [listError, setListError] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  const firstName = (user?.user_metadata?.full_name ?? "").trim().split(/\s+/)[0] ?? "";

  // The Support row's dot, once on load and on each page change (cheap). Its answer also says
  // whether Khaga Support is on for this workspace: off answers 404 support_disabled.
  useEffect(() => {
    let live = true;
    supportApi.unread().then(
      (r) => { if (live) { setUnread(r.unread); setSupport({ enabled: true }); } },
      (error) => { if (live && error instanceof SupportApiError && error.status === 404) setSupport({ enabled: false, open: false }); },
    );
    return () => { live = false; };
  }, [pathname]);

  const refreshList = useCallback(() => {
    supportApi.list().then(
      (r) => { setList(r.conversations); setUnread(r.unread); setListError(false); },
      () => setListError(true),
    );
  }, []);
  usePoll(refreshList, POLL_MS, open && enabled === true && (view.kind === "home" || view.kind === "messages"));

  // Share the counts with the Support row.
  useEffect(() => { setSupport({ unread, drafts: notes.length }); }, [unread, notes.length]);
  // Khaga's mood (khaga-sun-3d.tsx): random each time he arrives, and on each click.
  const [mood, setMood] = useState<KhagaMood>("happy");
  // Each time the panel opens it starts on Home. On desktop it sits above Khaga in the bottom-right corner;
  // fx/fy: how far the Support row is from him, the start (and end) of his flight (khaga-flight.ts).
  const [anchor, setAnchor] = useState<{ right: number; bottom: number; fx: number; fy: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    /* eslint-disable react-hooks/set-state-in-effect -- reset the view and place the panel when the row opens it */
    setView({ kind: "home" });
    // He arrives in a surprise mood each time.
    setMood((m) => nextMood(m));
    const button = document.querySelector<HTMLElement>('[data-testid="khaga-launcher"]');
    setAnchor(orbAnchor(button?.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }));
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [open]);
  // Khaga flies out of the Support row each time the panel opens ("in") and back home ("out", then gone)
  // when it closes. With reduced motion he simply appears and goes.
  const [robot, setRobot] = useState<"in" | "out" | null>(null);
  // While he lands, the panel's rows come in one after another (studio.css .khaga-panel-intro).
  const [intro, setIntro] = useState(false);
  const [robotFor, setRobotFor] = useState(open);
  if (robotFor !== open) {
    setRobotFor(open);
    setRobot(open ? "in" : robot && !prefersReducedMotion() ? "out" : null);
    setIntro(open);
  }
  useEffect(() => {
    if (!intro) return;
    const id = window.setTimeout(() => setIntro(false), 1400);
    return () => window.clearTimeout(id);
  }, [intro]);
  const orbRef = useRef<HTMLButtonElement>(null);
  // In his corner he follows the pointer: looks, leans, tilts, spins up and hops (khaga-reactions.ts).
  useKhagaReactions(orbRef, robot === "in" && anchor !== null);
  const fx = anchor?.fx;
  const fy = anchor?.fy;
  useLayoutEffect(() => {
    const el = orbRef.current;
    if (!el || fx === undefined || fy === undefined || robot === null) return;
    if (robot === "in") {
      const flight = flyIn(el, { fx, fy });
      return () => flight?.cancel();
    }
    // Home to the Support row; gone when he gets there.
    const flight = flyHome(el, { fx, fy });
    const done = () => setRobot((r) => (r === "out" ? null : r));
    if (flight) flight.onfinish = done;
    const backup = window.setTimeout(done, flight ? 1200 : 0);
    return () => { window.clearTimeout(backup); if (flight) { flight.onfinish = null; flight.cancel(); } };
  }, [robot, fx, fy]);
  // Desktop only: on a phone the panel fills the screen.
  const showRobot = robot !== null && anchor !== null;
  // A click on him: a spin and a pop into another random mood (rotate and scale properties, so his
  // float carries on underneath).
  const shuffleMood = () => {
    setMood((m) => nextMood(m));
    if (!prefersReducedMotion())
      orbRef.current?.querySelector("svg")?.animate(
        [{ rotate: "0deg", scale: "1" }, { rotate: "200deg", scale: "1.22" }, { rotate: "360deg", scale: "1" }],
        { duration: 560, easing: "cubic-bezier(0.3, 1.3, 0.5, 1)" });
  };
  // A notification asked for one conversation: after the open effect above put the panel on Home.
  useEffect(() => {
    if (!open || !thread) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- open the conversation the notification names
    setView({ kind: "thread", id: thread });
    setSupport({ thread: null });
  }, [open, thread]);
  useEffect(() => { setSupport({ annotating }); }, [annotating]);
  useEffect(() => () => setSupport({ open: false, annotating: false }), []);

  const close = useCallback(() => {
    setOpen(false);
    // Back to the Support row when it is on screen (on phones the drawer has closed).
    const button = document.querySelector<HTMLElement>('[data-testid="khaga-launcher"]');
    if (button && button.getBoundingClientRect().width > 0) button.focus();
  }, [setOpen]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  // Sending the saved notes (the annotate bar and Home share it). One clientRef per set of notes, so the
  // same notes sent again after a lost answer land once; partialThread: a send that went part way, so
  // the next Send adds the rest to the same ticket.
  const savedNotes = useMemo(() => notes.filter((n) => !n.pending), [notes]);
  const [noteSend, setNoteSend] = useState<NoteSendState>({ state: "idle", error: null });
  const [partialThread, setPartialThread] = useState<string | null>(null);
  const refs = useRef(new Map<string, string>());
  if (partialThread && notes.length === 0) setPartialThread(null);
  const sendAllNotes = useCallback(async (extra: string): Promise<{ id: string; thread: SupportThread } | null> => {
    if (noteSend.state === "sending" || savedNotes.length === 0) return null;
    setNoteSend({ state: "sending", error: null });
    try {
      const r = await sendNotes(supportApi, {
        notes: savedNotes, extra, page: pageView(pathname), threadId: partialThread,
        refFor: (ids) => {
          const key = ids.join(",");
          let ref = refs.current.get(key);
          if (!ref) { ref = crypto.randomUUID(); refs.current.set(key, ref); }
          return ref;
        },
        onSent: (ids) => removeNotes(ids, false),
      });
      refs.current.clear();
      setPartialThread(null);
      setNoteSend({ state: "idle", error: null });
      return r;
    } catch (e) {
      const err = e instanceof NoteSendError ? e : new NoteSendError("failed", null, []);
      if (err.id) setPartialThread(err.id);
      let message: string;
      if (err.code === "invalid") { reloadNotes(); message = t("noteSend.changed"); }
      else if (err.sent.length) message = t("noteSend.partly");
      else message = t.has(`sendErrors.${err.code}`) ? t(`sendErrors.${err.code}`) : t("noteSend.failed");
      setNoteSend({ state: "error", error: message });
      return null;
    }
  }, [noteSend.state, savedNotes, pathname, partialThread, removeNotes, reloadNotes, t]);

  if (enabled !== true) return <Suspense fallback={null}><SupportLinkOpener enabled={enabled} /></Suspense>;
  const startAnnotating = () => { setOpen(false); setNoteSend({ state: "idle", error: null }); setAnnotating(true); };
  const route = notesRoute(savedNotes);

  return (
    <>
      <Suspense fallback={null}><SupportLinkOpener enabled={enabled} /></Suspense>
      {open && (
        <div
          ref={panelRef}
          {...{ [OWN]: "" }}
          role="dialog"
          style={anchor ? { right: anchor.right, bottom: anchor.bottom, ...(view.kind === "home" ? { maxHeight: panelH(anchor) } : { height: panelH(anchor) }) } : undefined}
          aria-label={t("title")}
          tabIndex={-1}
          data-testid="khaga-panel"
          className={cn(
            "bg-background text-foreground fixed z-50 flex flex-col overflow-hidden outline-none",
            // Full screen on phones; on desktop a compact card just above Khaga in the bottom-right corner,
            // popping out of him once he lands (studio.css .khaga-panel-pop).
            "inset-0 lg:inset-auto lg:right-6 lg:bottom-[100px] lg:max-h-[min(520px,calc(100dvh-116px))] lg:w-[360px] lg:rounded-[22px]",
            "khaga-panel-pop animate-in fade-in-0 duration-200 ease-out motion-reduce:animate-none", intro && "khaga-panel-intro",
            "lg:shadow-[0_24px_64px_-16px_rgb(0_0_0/0.35),0_6px_16px_-6px_rgb(0_0_0/0.15)] lg:ring-1 lg:ring-black/[0.06] dark:lg:ring-white/10",
          )}
        >
          {view.kind === "home" && (
            <HomeView
              firstName={firstName} list={list} listError={listError} notes={notes} pathname={pathname}
              onClose={close} onOpenThread={(id) => setView({ kind: "thread", id })} onAsk={() => setView({ kind: "thread", id: null })}
              onArticle={(id) => setView({ kind: "article", id, back: { kind: "home" } })} onAnnotate={startAnnotating}
              onRemoveNote={(id) => removeNotes([id])} onClearNotes={() => removeNotes(savedNotes.map((n) => n.id))}
              savedCount={savedNotes.length} route={route} sendState={noteSend}
              onSendNotes={async (extra) => {
                const r = await sendAllNotes(extra);
                if (r) setView({ kind: "thread", id: r.id, initial: r.thread });
                return !!r;
              }}
            />
          )}
          {view.kind === "messages" && (
            <MessagesView list={list} listError={listError} onClose={close} onRetry={refreshList}
              onOpenThread={(id) => setView({ kind: "thread", id })} onAsk={() => setView({ kind: "thread", id: null })} />
          )}
          {view.kind === "thread" && (
            <ThreadView
              key={view.id ?? "new"} id={view.id} initial={view.initial} notes={savedNotes} onClose={close}
              onBack={() => { setView({ kind: "messages" }); refreshList(); }}
              onCreated={(id, initial) => setView({ kind: "thread", id, initial })}
              onSentNotes={(ids) => removeNotes(ids, false)}
              onArticle={(id) => setView((v) => ({ kind: "article", id, back: v }))}
              onSeen={() => supportApi.unread().then((r) => setUnread(r.unread), () => undefined)}
            />
          )}
          {view.kind === "article" && (
            <ArticleView id={view.id} onBack={() => setView(view.back)} onClose={close} onAsk={() => setView({ kind: "thread", id: null })} />
          )}

          {(view.kind === "home" || view.kind === "messages") && (
            <nav aria-label={t("tabsLabel")} className="border-border/70 bg-background/95 grid shrink-0 grid-cols-2 border-t px-6 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur">
              {(["home", "messages"] as const).map((tab) => {
                const Icon = tab === "home" ? Home : MessageSquareText;
                const active = view.kind === tab;
                return (
                  <button key={tab} type="button" onClick={() => setView({ kind: tab })} aria-current={active ? "page" : undefined}
                    className={cn("relative flex flex-col items-center gap-0.5 rounded-xl py-1.5 text-[11px] font-semibold transition-colors", FOCUS,
                      active ? "text-primary" : "text-muted-foreground hover:text-foreground")}>
                    <Icon className="size-5" strokeWidth={active ? 2.4 : 1.8} />
                    {t(`tabs.${tab}`)}
                    {tab === "messages" && unread > 0 && <span className="absolute top-1 right-[calc(50%-18px)] size-2 rounded-full bg-red-500" />}
                  </button>
                );
              })}
            </nav>
          )}
        </div>
      )}

      {showRobot && createPortal(
        // Khaga, the small 3D orb (khaga-sun-3d.tsx): he flies from the Support row to the bottom-right
        // corner (khaga-flight.ts), floats and blinks there with his eyes on the pointer, and flies back home
        // when the panel closes. On <body>, so the shell's raised-sheet frame never boxes him.
        <button
          ref={orbRef}
          type="button"
          {...{ [OWN]: "" }}
          data-testid="khaga-robot"
          data-state={robot}
          onClick={shuffleMood}
          onContextMenu={(e) => { e.preventDefault(); close(); }}
          aria-label={`${t("mood.label")}: ${t(`mood.${mood}`)}`}
          title={t("mood.hint")}
          tabIndex={robot === "in" ? 0 : -1}
          style={{ right: ORB.inset, bottom: ORB.inset, width: ORB.size, height: ORB.size }}
          className={cn("khaga-orb-fly khaga-orb-dock fixed z-50 hidden rounded-full select-none lg:block", FOCUS)}
        >
          <span aria-hidden="true" className="khaga-orb pointer-events-none relative block size-full">
            <span className="khaga-orb-glow" />
            <span className="khaga-orb-shadow" />
            <KhagaSun3D mood={mood} className="relative size-full" />
          </span>
        </button>,
        document.body,
      )}

      {annotating && (
        <AnnotateLayer
          pathname={pathname}
          notes={notes.filter((a) => a.path === notePath(pathname) && !a.pending)}
          numberOf={(id) => notes.findIndex((a) => a.id === id) + 1}
          full={notes.length >= MAX_NOTES}
          onAdd={addNote}
          role={accountRole}
          onRemove={(id) => removeNotes([id])}
          onDone={() => { setAnnotating(false); setView({ kind: "home" }); setOpen(true); }}
          pill={{
            count: savedNotes.length, pending: notes.some((n) => n.pending), route, state: noteSend.state, error: noteSend.error,
            onSend: (extra) => {
              void sendAllNotes(extra).then((r) => {
                if (!r) return;
                setAnnotating(false);
                openSupportThread(r.id);
              });
            },
          }}
        />
      )}
    </>
  );
}

const SUPPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A support_update notification links to ?support=<conversation id> on the current page: open the panel
 * on that conversation (once Khaga Support is known to be on), then drop the parameter from the URL.
 */
export function SupportLinkOpener({ enabled }: { enabled: boolean | null }) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const id = params.get("support");
  useEffect(() => {
    if (id === null || enabled === null) return;
    if (enabled && SUPPORT_ID.test(id)) openSupportThread(id.toLowerCase());
    const rest = new URLSearchParams(params.toString());
    rest.delete("support");
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [id, enabled, params, pathname, router]);
  return null;
}

function CloseButton({ onClose, light = false }: { onClose: () => void; light?: boolean }) {
  const t = useTranslations("KhagaSupport");
  return (
    <button type="button" onClick={onClose} aria-label={t("close")} title={t("close")}
      className={cn("grid size-9 shrink-0 place-items-center rounded-full transition-colors", FOCUS,
        light ? "hover:bg-black/5 dark:hover:bg-white/10" : "hover:bg-muted")}>
      <X className="size-5" />
    </button>
  );
}

const CARD = "bg-card rounded-2xl shadow-[0_1px_2px_rgb(0_0_0/0.06),0_4px_16px_-6px_rgb(0_0_0/0.12)] ring-1 ring-black/[0.05] dark:ring-white/10";

function StatusBadge({ c }: { c: Pick<SupportConversationView, "status" | "handedOff"> }) {
  const t = useTranslations("KhagaSupport");
  const key = c.status === "resolved" ? "resolved" : c.handedOff ? "withTeam" : "withKhaga";
  return (
    <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-semibold",
      key === "resolved" ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
        : key === "withTeam" ? "bg-blue-500/12 text-blue-700 dark:text-blue-300" : "bg-muted text-muted-foreground")}>
      {t(`status.${key}`)}
    </span>
  );
}

const CHIP_TONE = {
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
      className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap", CHIP_TONE[state])}>
      <span className="font-mono">{c.ticketKey}</span>·<span>{t(`ticket.${state}`)}</span>
    </span>
  );
}

function useWhen() {
  const format = useFormatter();
  // A shared clock, so "2 minutes ago" moves on and next-intl has its reference time.
  const now = useNow({ updateInterval: 60_000 });
  return (iso: string) => {
    const d = new Date(iso);
    return now.getTime() - d.getTime() < 7 * 86_400_000 ? format.relativeTime(d, now) : format.dateTime(d, { dateStyle: "medium" });
  };
}

function ConversationRow({ c, onOpen }: { c: SupportConversationView; onOpen: () => void }) {
  const t = useTranslations("KhagaSupport");
  const when = useWhen();
  return (
    <button type="button" onClick={onOpen} data-testid="khaga-conversation"
      className={cn("hover:bg-muted/60 flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition-colors", FOCUS)}>
      <span className="bg-muted relative grid size-10 shrink-0 place-items-center rounded-full">
        {c.handedOff ? <UserRound className="text-muted-foreground size-5" /> : <KhagaIcon character="support" className="size-7" />}
        {c.unread && <span aria-label={t("unread")} className="ring-background absolute top-0 right-0 size-2.5 rounded-full bg-red-500 ring-2" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className={cn("min-w-0 flex-1 truncate text-[14px]", c.unread ? "font-semibold" : "font-medium")}>{c.subject}</span>
          <span className="text-muted-foreground shrink-0 text-[11px]">{when(c.lastMessageAt)}</span>
        </span>
        <span className="text-muted-foreground flex items-center gap-2 text-[12px]">
          <span className="min-w-0 flex-1 truncate">
            {c.authorName ? `${c.authorName} · ` : ""}{c.previewNotice ? t(`notice.${c.previewNotice}`) : c.preview ?? ""}
          </span>
          {c.ticketKey ? <TicketChip c={c} /> : <StatusBadge c={c} />}
        </span>
      </span>
    </button>
  );
}

function NoteThumb({ note }: { note: Note }) {
  const t = useTranslations("KhagaSupport");
  const remote = useSupportFile(note.preview ? null : note.screenshotId);
  const src = note.preview ?? remote;
  const [open, setOpen] = useState(false);
  if (!note.screenshotId && !note.preview) return null;
  return (
    <>
      <button type="button" onClick={() => src && setOpen(true)} disabled={!src} aria-label={t("viewScreenshot")} title={t("viewScreenshot")}
        className={cn("bg-muted h-9 w-14 shrink-0 overflow-hidden rounded-md ring-1 ring-black/[0.06] dark:ring-white/10", FOCUS)}>
        {/* eslint-disable-next-line @next/next/no-img-element -- a blob: URL of the member's own screenshot */}
        {src && <img src={src} alt="" className="size-full object-cover" />}
      </button>
      {open && src && <Lightbox src={src} alt={t("viewScreenshot")} onClose={() => setOpen(false)} />}
    </>
  );
}

function HomeView({ firstName, list, listError, notes, pathname, onClose, onOpenThread, onAsk, onArticle, onAnnotate, onRemoveNote, onClearNotes,
  savedCount, route, sendState, onSendNotes }: {
  firstName: string; list: SupportConversationView[] | null; listError: boolean; notes: Note[]; pathname: string;
  onClose: () => void; onOpenThread: (id: string) => void; onAsk: () => void; onArticle: (id: string) => void;
  onAnnotate: () => void; onRemoveNote: (id: string) => void; onClearNotes: () => void;
  /** Saved notes (not still saving), where they would go, and the shared send state. */
  savedCount: number; route: NotesRoute; sendState: NoteSendState; onSendNotes: (extra: string) => Promise<boolean>;
}) {
  const t = useTranslations("KhagaSupport");
  const [extra, setExtra] = useState("");
  const sendingNotes = sendState.state === "sending";
  const submitNotes = async () => {
    if (sendingNotes || savedCount === 0) return;
    if (await onSendNotes(extra)) setExtra("");
  };
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<HelpResult[] | null>(null);
  const [searchError, setSearchError] = useState(false);
  const [copied, setCopied] = useState(false);
  const recent = list?.find((c) => c.own) ?? null;
  const report = useMemo(() => (notes.length ? buildReport(notes, t("reportHeading")) : ""), [notes, t]);
  const here = notePath(pathname);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clearing the box clears the results
      setResults(null);
      return;
    }
    let live = true;
    const id = window.setTimeout(() => {
      supportApi.search(q.slice(0, 200)).then(
        (r) => { if (live) { setResults(r.articles); setSearchError(false); } },
        () => { if (live) setSearchError(true); },
      );
    }, 250);
    return () => { live = false; window.clearTimeout(id); };
  }, [query]);

  const copyReport = async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error(t("copyFailed"));
    }
  };

  return (
    <div className="slim-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
      {/* One compact row: Khaga, the greeting and Close. Home fits the panel without scrolling. */}
      <div className="bg-[linear-gradient(160deg,rgb(0_113_227/0.22),rgb(0_113_227/0.08)_45%,rgb(242_138_36/0.12)_75%,var(--background))] px-4 pt-4 pb-9">
        <div className="flex items-center gap-3">
          <KhagaIcon character="support" className="size-10" />
          <h2 className="min-w-0 flex-1 leading-tight">
            <span className="text-muted-foreground block truncate text-[12px] font-medium">{firstName ? t("greeting", { name: firstName }) : t("greetingAnonymous")}</span>
            <span className="block text-[17px] font-semibold tracking-tight">{t("headline")}</span>
          </h2>
          <CloseButton onClose={onClose} light />
        </div>
      </div>

      <div className="-mt-5 flex flex-col gap-2 px-3 pb-3">
        {recent && (
          <section className={cn(CARD, "p-1")} aria-label={t("recent")}>
            <h3 className="px-3 pt-1.5 text-[12px] font-semibold">{t("recent")}</h3>
            <ConversationRow c={recent} onOpen={() => onOpenThread(recent.id)} />
          </section>
        )}

        {/* Ask and Annotate as one grouped card; saved page notes list under Annotate. */}
        <div className={cn(CARD, "divide-border/70 divide-y overflow-hidden")}>
          <button type="button" onClick={onAsk} data-testid="khaga-ask"
            className={cn("hover:bg-muted/40 flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors", FOCUS)}>
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-semibold">{t("ask")}</span>
              <span className="text-muted-foreground block text-[12px] lg:truncate">{t("askHint")}</span>
            </span>
            <Send className="text-primary size-[18px] shrink-0" />
          </button>
          <button type="button" onClick={onAnnotate} disabled={notes.length >= MAX_NOTES} data-testid="khaga-annotate"
            className={cn("hover:bg-muted/40 flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors disabled:opacity-50", FOCUS)}>
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-semibold">{t("annotate")}</span>
              <span className="text-muted-foreground block text-[12px] lg:truncate">{t("annotateHint")}</span>
            </span>
            <MousePointerClick className="text-primary size-[18px] shrink-0" />
          </button>
          {notes.length > 0 && (
            <div>
              <div className="flex items-center px-4 pt-2.5 pb-1">
                <h3 className="text-muted-foreground flex-1 text-[11px] font-semibold tracking-wide uppercase">{t("notes", { count: notes.length })}</h3>
                <button type="button" onClick={onClearNotes}
                  className={cn("text-muted-foreground hover:text-destructive rounded-md px-1.5 py-0.5 text-[12px] transition-colors", FOCUS)}>
                  {t("clearAll")}
                </button>
              </div>
              <ol className="slim-scroll max-h-32 space-y-0.5 overflow-y-auto px-2 pb-2" data-testid="khaga-notes">
                {notes.map((a, i) => (
                  <li key={a.id} className="hover:bg-muted/60 group/note flex items-start gap-2.5 rounded-xl px-2 py-2">
                    <span className="bg-primary text-primary-foreground mt-0.5 grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold tabular-nums">{i + 1}</span>
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-3 block text-[13px] leading-snug whitespace-pre-line">{a.note}</span>
                      <span className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1 text-[11px]">
                        <span className="shrink-0">{a.path === here ? t("thisPage") : a.path} ·</span>
                        <ElementChip element={a.element} />
                      </span>
                    </span>
                    <NoteThumb note={a} />
                    {a.pending ? (
                      <Loader2 aria-label={t("saving")} className="text-muted-foreground mt-1 size-4 shrink-0 animate-spin" />
                    ) : (
                      <button type="button" onClick={() => onRemoveNote(a.id)} aria-label={t("remove")} title={t("remove")}
                        className={cn("text-muted-foreground hover:bg-muted hover:text-foreground grid size-7 shrink-0 place-items-center rounded-full opacity-60 transition group-hover/note:opacity-100 focus-visible:opacity-100", FOCUS)}>
                        <Trash2 className="size-3.5" />
                      </button>
                    )}
                  </li>
                ))}
              </ol>
              <form className="border-border/70 border-t p-3" onSubmit={(e) => { e.preventDefault(); void submitNotes(); }}>
                <input
                  value={extra}
                  maxLength={300}
                  disabled={sendingNotes}
                  onChange={(e) => setExtra(e.target.value)}
                  placeholder={t("noteSend.extraPlaceholder")}
                  aria-label={t("noteSend.extraLabel")}
                  className={cn("bg-muted placeholder:text-muted-foreground block h-9 w-full rounded-xl px-3 text-[13px] disabled:opacity-60", FOCUS)}
                />
                <p className="text-muted-foreground mt-1 px-1 text-[11px] leading-snug">{route === "team" ? t("noteSend.toTeam") : t("noteSend.toKhaga")}</p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <button type="button" onClick={copyReport} disabled={sendingNotes}
                    className={cn("bg-muted hover:bg-muted/70 flex h-9 items-center justify-center gap-1.5 rounded-xl text-[13px] font-medium transition-colors disabled:opacity-50", FOCUS)}>
                    {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                    {copied ? t("copied") : t("copy")}
                  </button>
                  <button type="submit" disabled={sendingNotes || savedCount === 0} data-testid="khaga-notes-send"
                    className={cn("bg-primary text-primary-foreground hover:bg-primary/90 flex h-9 items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold transition-colors disabled:opacity-50", FOCUS)}>
                    {sendingNotes ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
                    {sendingNotes ? t("noteSend.sending") : t("noteSend.title", { count: savedCount })}
                  </button>
                </div>
                {sendState.state === "error" && sendState.error && (
                  <p role="alert" className="text-destructive mt-1.5 px-1 text-[12px] leading-snug">{sendState.error}</p>
                )}
              </form>
            </div>
          )}
        </div>

        <section className={cn(CARD, "p-1.5")} aria-label={t("searchLabel")}>
          <label className="bg-muted flex items-center gap-2 rounded-xl px-3">
            <BookOpen className="text-muted-foreground size-4 shrink-0" />
            <input
              type="search"
              value={query}
              maxLength={200}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchLabel")}
              className="placeholder:text-muted-foreground h-9 min-w-0 flex-1 bg-transparent text-[14px] outline-none"
            />
          </label>
          {searchError ? <p role="alert" className="text-destructive px-2 pt-2 text-[12px]">{t("searchFailed")}</p>
            : results && results.length === 0 ? <p className="text-muted-foreground px-2 pt-2 text-[12px]">{t("searchEmpty")}</p>
            : results ? (
              <ul className="pt-1">
                {results.map((a) => (
                  <li key={a.id}>
                    <button type="button" onClick={() => onArticle(a.id)} data-testid="khaga-article-result"
                      className={cn("hover:bg-muted/60 flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left", FOCUS)}>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">{a.title}</span>
                        <span className="text-muted-foreground line-clamp-2 block text-[12px]">{a.excerpt}</span>
                      </span>
                      <ChevronRight className="text-muted-foreground size-4 shrink-0" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
        </section>

        {listError && <p role="alert" className="text-muted-foreground px-1 text-[12px]">{t("loadFailed")}</p>}
      </div>
    </div>
  );
}

function MessagesView({ list, listError, onClose, onRetry, onOpenThread, onAsk }: {
  list: SupportConversationView[] | null; listError: boolean; onClose: () => void; onRetry: () => void;
  onOpenThread: (id: string) => void; onAsk: () => void;
}) {
  const t = useTranslations("KhagaSupport");
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="border-border/70 flex shrink-0 items-center gap-2 border-b px-4 py-3">
        <h2 className="flex-1 text-center text-[16px] font-semibold">{t("tabs.messages")}</h2>
        <CloseButton onClose={onClose} />
      </header>
      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto p-2">
        {listError && !list ? (
          <div className="flex flex-col items-center gap-2 p-6 text-center">
            <p role="alert" className="text-muted-foreground text-[13px]">{t("loadFailed")}</p>
            <button type="button" onClick={onRetry} className={cn("text-primary rounded-md px-2 text-[13px] font-semibold", FOCUS)}>{t("retry")}</button>
          </div>
        ) : !list ? (
          <p role="status" className="text-muted-foreground p-6 text-center text-[13px]">{t("loading")}</p>
        ) : list.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-8 text-center">
            <MessageSquareText className="text-muted-foreground size-8" />
            <p className="text-[14px] font-semibold">{t("noMessages")}</p>
            <p className="text-muted-foreground text-[13px]">{t("noMessagesHint")}</p>
          </div>
        ) : (
          <ul className="flex flex-col">
            {list.map((c) => <li key={c.id}><ConversationRow c={c} onOpen={() => onOpenThread(c.id)} /></li>)}
          </ul>
        )}
      </div>
      <div className="shrink-0 px-4 pb-3">
        <button type="button" onClick={onAsk}
          className={cn("bg-primary text-primary-foreground hover:bg-primary/90 mx-auto flex h-10 items-center gap-2 rounded-full px-5 text-[14px] font-semibold shadow-sm transition-colors", FOCUS)}>
          {t("ask")}
          <Send className="size-4" />
        </button>
      </div>
    </div>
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
  const member = m.author === "member";
  const hasBody = !!(m.notice || m.body);
  return (
    <li className={cn("flex max-w-[88%] flex-col gap-1", member ? "items-end self-end" : "items-start self-start")} data-testid={`khaga-message-${m.author}`}>
      {!member && (
        <span className="text-muted-foreground flex items-center gap-1.5 text-[11px]">
          {m.author === "khaga" ? <KhagaIcon character="support" className="size-4" /> : <UserRound className="size-3.5" />}
          {m.author === "staff" && m.staffName ? t("author.staffNamed", { name: m.staffName }) : t(`author.${m.author === "staff" ? "staff" : "khaga"}`)}
        </span>
      )}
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

function ThreadView({ id, initial, notes, onClose, onBack, onCreated, onSentNotes, onArticle, onSeen }: {
  id: string | null; initial?: SupportThread; notes: Note[]; onClose: () => void; onBack: () => void;
  onCreated: (id: string, thread: SupportThread) => void;
  onSentNotes: (ids: string[]) => void; onArticle: (id: string) => void; onSeen: () => void;
}) {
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
    supportApi.thread(id).then(accept, () => setLoadError(true));
  }, [id, accept]);
  const creatingTicket = fastWindow && thread?.conversation.handedOff === true && !thread.conversation.ticketKey;
  usePoll(refresh, creatingTicket ? FAST_POLL_MS : POLL_MS, id !== null);

  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [thread?.messages.length, sending, thread?.conversation.ticketStatus]);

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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="border-border/70 flex shrink-0 items-center gap-1.5 border-b px-2 py-2">
        <button type="button" onClick={onBack} aria-label={t("back")} title={t("back")}
          className={cn("hover:bg-muted grid size-9 place-items-center rounded-full", FOCUS)}>
          <ArrowLeft className="size-5" />
        </button>
        <span className="bg-muted grid size-9 shrink-0 place-items-center rounded-full">
          {conversation?.handedOff ? <UserRound className="text-muted-foreground size-5" /> : <KhagaIcon character="support" className="size-7" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-semibold">{conversation?.subject ?? t("newConversation")}</span>
          <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-[11px]">
            {conversation?.ticketKey ? <TicketChip c={conversation} />
              : <span className="truncate">{conversation?.handedOff ? t("teamReplies") : t("khagaReplies")}</span>}
          </span>
        </span>
        {conversation && own && status !== "resolved" && (
          <button type="button" onClick={() => act(() => supportApi.resolve(conversation.id))} disabled={busy}
            className={cn("text-muted-foreground hover:bg-muted hover:text-foreground rounded-full px-2.5 py-1 text-[12px] font-medium disabled:opacity-50", FOCUS)}>
            {t("resolve")}
          </button>
        )}
        <CloseButton onClose={onClose} />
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
                <span className="text-muted-foreground flex items-center gap-1.5 text-[11px]"><KhagaIcon character="support" className="size-4" />{t("author.khaga")}</span>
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
        <div className="shrink-0 px-4 pb-2">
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
      {conversation && status === "resolved" && own && (
        <p className="text-muted-foreground shrink-0 px-4 pb-2 text-center text-[12px]">{t("resolvedHint")}</p>
      )}
      {error && <p role="alert" className="text-destructive shrink-0 px-4 pb-2 text-[12px]">{error}</p>}

      {own ? (
        <SupportComposer
          placeholder={status === "bot" ? t("placeholderKhaga") : t("placeholderTeam")}
          notes={Math.min(notes.length, NOTES_PER_MESSAGE)}
          defaultAttachNotes={false}
          sending={!!sending}
          onSend={send}
        />
      ) : (
        <p className="text-muted-foreground border-border/70 shrink-0 border-t p-3 text-center text-[12px]">{t("teammateThread")}</p>
      )}
    </div>
  );
}

function ArticleView({ id, onBack, onClose, onAsk }: { id: string; onBack: () => void; onClose: () => void; onAsk: () => void }) {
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
          <ArrowLeft className="size-5" />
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
              <p className="mt-3 text-[14px] leading-relaxed whitespace-pre-line">{article.body}</p>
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

/** The element under the pointer, skipping Khaga Support's own layers. */
function pickAt(x: number, y: number): Element | null {
  for (const el of document.elementsFromPoint(x, y)) {
    if (el.closest(`[${OWN}]`)) continue;
    if (el === document.documentElement || el === document.body) return null;
    return el;
  }
  return null;
}

type Shot = { state: "capturing" } | { state: "ready"; shot: Screenshot; url: string } | { state: "none" };

/** What the annotate bar shows besides the layer's own state (annotate-pill.tsx). */
interface PillProps {
  count: number; pending: boolean; route: NotesRoute; state: NoteSendState["state"]; error: string | null; onSend: (extra: string) => void;
}

function AnnotateLayer({ pathname, notes, numberOf, full, onAdd, onRemove, onDone, role, pill }: {
  pathname: string;
  pill: PillProps;
  role: string | null;
  notes: Note[];
  numberOf: (id: string) => number;
  full: boolean;
  onAdd: (draft: Omit<SupportDraftView, "id" | "screenshotId" | "createdAt" | "updatedAt">, shot: Screenshot | null) => void;
  onRemove: (id: string) => void;
  onDone: () => void;
}) {
  const t = useTranslations("KhagaSupport");
  const [hover, setHover] = useState<{ el: Element; box: Box } | null>(null);
  const [draft, setDraft] = useState<{ el: Element; box: Box; note: string; where: CapturedLocation; report: ReportDraft } | null>(null);
  const [shot, setShot] = useState<Shot>({ state: "none" });
  const [zoom, setZoom] = useState(false);
  // Re-measures pins and outlines when the page scrolls or resizes.
  const [, setTick] = useState(0);
  const frame = useRef(0);
  const capture = useRef(0);

  useEffect(() => {
    const remeasure = () => {
      cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => setTick((n) => n + 1));
    };
    window.addEventListener("scroll", remeasure, true);
    window.addEventListener("resize", remeasure);
    return () => {
      cancelAnimationFrame(frame.current);
      window.removeEventListener("scroll", remeasure, true);
      window.removeEventListener("resize", remeasure);
    };
  }, []);

  const dropShot = useCallback(() => {
    capture.current += 1;
    setShot((s) => {
      if (s.state === "ready") URL.revokeObjectURL(s.url);
      return { state: "none" };
    });
  }, []);

  const cancel = useCallback(() => { setDraft(null); dropShot(); }, [dropShot]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // defaultPrevented: the bar's send box closed on this Escape (annotate-pill.tsx).
      if (e.key !== "Escape" || zoom || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      if (draft) cancel();
      else onDone();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draft, onDone, cancel, zoom]);

  const begin = (el: Element) => {
    setDraft({ el, box: boxOf(el), note: "", where: captureLocation(el), report: emptyReport() });
    setHover(null);
    // The masked screenshot is taken now, while the page shows what the member picked.
    const run = ++capture.current;
    setShot({ state: "capturing" });
    captureElement(el).then((s) => {
      if (run !== capture.current) return;
      setShot(s ? { state: "ready", shot: s, url: URL.createObjectURL(s.blob) } : { state: "none" });
    });
  };

  const save = () => {
    if (!draft || !draft.note.trim() || shot.state === "capturing" || reportBlocked(draft.report)) return;
    onAdd({
      path: notePath(pathname),
      selector: selectorFor(draft.el),
      element: describeElement(draft.el),
      note: draft.note.trim().slice(0, SUPPORT_LIMITS.annotationNote),
      rect: rectOf(draft.el),
      viewport: viewportNow(),
      details: {
        ...draft.where,
        page: pageNow(role),
        errors: recentErrors(),
        report: reportOf(draft.report),
      },
    }, shot.state === "ready" ? shot.shot : null);
    // The note keeps the screenshot; this layer lets go of its preview URL only.
    capture.current += 1;
    setShot({ state: "none" });
    setDraft(null);
  };

  // Where the note card goes: under the element when there is room, else above it.
  const card = draft && (() => {
    const width = Math.min(320, window.innerWidth - 24);
    const left = Math.min(Math.max(12, draft.box.left), window.innerWidth - width - 12);
    const below = draft.box.top + draft.box.height + 10;
    const top = below + 400 < window.innerHeight ? below : Math.max(12, draft.box.top - 410);
    return { width, left, top };
  })();
  const element = draft ? describeElement(draft.el) : null;

  return (
    <div {...{ [OWN]: "" }}>
      {/* Catches the pointer so nothing on the page reacts while annotating. */}
      <div
        className="fixed inset-0 z-[90] cursor-crosshair"
        onPointerMove={(e) => {
          if (draft || full) return;
          const el = pickAt(e.clientX, e.clientY);
          setHover(el ? { el, box: boxOf(el) } : null);
        }}
        onPointerLeave={() => setHover(null)}
        onClick={(e) => {
          if (draft) { cancel(); return; }
          if (full) return;
          const el = pickAt(e.clientX, e.clientY);
          if (el) begin(el);
        }}
      />

      {/* Saved notes on this page, numbered like the list in the panel. */}
      {notes.map((a) => {
        const el = findElement(a.selector);
        if (!el) return null;
        const b = boxOf(el);
        if (b.width === 0 && b.height === 0) return null;
        return (
          <div key={a.id} className="pointer-events-none fixed z-[91]" style={{ top: b.top, left: b.left, width: b.width, height: b.height }}>
            <div className="border-primary/70 bg-primary/[0.06] absolute inset-0 rounded-md border-2 border-dashed" />
            <button
              type="button"
              onClick={() => onRemove(a.id)}
              title={`${a.note}\n${t("removeHint")}`}
              aria-label={t("removeNumbered", { number: numberOf(a.id) })}
              className="bg-primary text-primary-foreground ring-card pointer-events-auto absolute -top-2.5 -left-2.5 grid size-6 place-items-center rounded-full text-[11px] font-semibold tabular-nums shadow-md ring-2 outline-none focus-visible:ring-ring/50"
            >
              {numberOf(a.id)}
            </button>
          </div>
        );
      })}

      {/* The element under the pointer, or the one being annotated. */}
      {(draft ?? hover) && (() => {
        const target = (draft ?? hover)!;
        const b = draft ? target.box : boxOf(target.el);
        const d = describeElement(target.el);
        return (
          <div className="pointer-events-none fixed z-[92]" style={{ top: b.top - 3, left: b.left - 3, width: b.width + 6, height: b.height + 6 }}>
            <div className="border-primary bg-primary/[0.08] absolute inset-0 rounded-lg border-2 shadow-[0_0_0_4px_color-mix(in_oklab,var(--primary)_18%,transparent)]" />
            {!draft && (
              <span className="bg-foreground text-background absolute -top-6 left-0 max-w-[260px] truncate rounded-md px-1.5 py-0.5 font-mono text-[11px] font-medium shadow">
                {`<${d.tag}/>`}{d.label ? ` ${d.label}` : ""}
              </span>
            )}
          </div>
        );
      })()}

      {/* The note being written, with the screenshot that will go with it. */}
      {draft && card && element && (
        <form
          onSubmit={(e) => { e.preventDefault(); save(); }}
          onClick={(e) => e.stopPropagation()}
          data-testid="khaga-note-card"
          className="bg-popover text-popover-foreground fixed z-[94] rounded-2xl p-3 shadow-[0_18px_50px_-12px_rgb(0_0_0/0.35),0_4px_12px_-4px_rgb(0_0_0/0.15)] ring-1 ring-black/[0.06] dark:ring-white/10"
          style={{ top: card.top, left: card.left, width: card.width }}
        >
          <div className="mb-2 flex items-center gap-2">
            <KhagaIcon character="support" className="size-5" />
            <span className="min-w-0 flex-1"><ElementChip element={element} /></span>
          </div>
          {/* What the note will say about where it is. */}
          <p data-testid="khaga-note-crumbs" title={draft.where.location.crumbs.join(" › ")}
            className="text-muted-foreground -mt-1 mb-2 truncate pl-7 text-[11px]">
            {draft.where.location.crumbs.slice(1, -1).join(" › ")}
          </p>
          <div className="mb-2" data-testid="khaga-shot-preview">
            {shot.state === "capturing" ? (
              <p className="bg-muted text-muted-foreground flex h-[72px] items-center justify-center gap-2 rounded-xl text-[12px]">
                <Loader2 className="size-4 animate-spin" />{t("capturing")}
              </p>
            ) : shot.state === "ready" ? (
              <div className="flex items-start gap-2">
                <button type="button" onClick={() => setZoom(true)} aria-label={t("viewScreenshot")}
                  className={cn("bg-muted h-[72px] w-[120px] shrink-0 overflow-hidden rounded-xl ring-1 ring-black/[0.06] dark:ring-white/10", FOCUS)}>
                  {/* eslint-disable-next-line @next/next/no-img-element -- a blob: URL of the screenshot the member is about to attach */}
                  <img src={shot.url} alt="" className="size-full object-cover" />
                </button>
                <span className="text-muted-foreground flex min-w-0 flex-1 flex-col gap-1 text-[11px] leading-snug">
                  {t("screenshotMasked")}
                  <button type="button" onClick={dropShot}
                    className={cn("text-destructive w-fit rounded-md text-[12px] font-medium", FOCUS)}>{t("removeScreenshot")}</button>
                </span>
              </div>
            ) : (
              <p className="text-muted-foreground text-[11px]">{t("noScreenshotSaved")}</p>
            )}
          </div>
          <NoteKindPicker value={draft.report.kind} onChange={(kind) => setDraft({ ...draft, report: { ...draft.report, kind } })} />
          <textarea
            autoFocus
            rows={2}
            value={draft.note}
            maxLength={SUPPORT_LIMITS.annotationNote}
            placeholder={t(`report.prompt.${draft.report.kind}`)}
            aria-label={t(`report.prompt.${draft.report.kind}`)}
            onChange={(e) => setDraft({ ...draft, note: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); } }}
            className={cn("bg-muted placeholder:text-muted-foreground block w-full resize-none rounded-xl px-3 py-2 text-[13px] leading-snug", FOCUS)}
          />
          <NoteReportFields value={draft.report} onChange={(report) => setDraft({ ...draft, report })} />
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <button type="button" onClick={cancel}
              className={cn("hover:bg-muted h-8 rounded-lg px-3 text-[13px] font-medium transition-colors", FOCUS)}>
              {t("cancel")}
            </button>
            <button type="submit" disabled={!draft.note.trim() || shot.state === "capturing" || reportBlocked(draft.report)}
              className={cn("bg-primary text-primary-foreground hover:bg-primary/90 h-8 rounded-lg px-3 text-[13px] font-semibold transition-colors disabled:opacity-50", FOCUS)}>
              {t("save")}
            </button>
          </div>
        </form>
      )}
      {zoom && shot.state === "ready" && <Lightbox src={shot.url} alt={t("viewScreenshot")} onClose={() => setZoom(false)} />}

      {/* The annotate bar: movable, with Send once a note is saved. */}
      <AnnotatePill {...pill} full={full} writing={draft !== null} onDone={onDone} />
    </div>
  );
}
