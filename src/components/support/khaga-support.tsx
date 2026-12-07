"use client";

// Khaga Support: the in-product support messenger. "Support" in the sidebar, below Settings
// (support-button.tsx), opens a panel beside it (360 wide, at most 520 tall; full screen on a phone)
// with two tabs. Home is only as tall as its content and does not scroll:
//   Home      a greeting, the member's latest support conversation, "Ask a question" (Khaga answers
//             from the Bodhinox help first, then the team), "Search for help" over the help articles,
//             and "Annotate this page".
//   Messages  the member's support conversations; each opens its chat.
// In a chat, "Talk to a person" hands it to the Bodhinox team, who answer from the platform console.
// The panel polls while it is open (no realtime channel); the launcher's badge shows unseen replies.
// On desktop, opening Support sends the small 3D Khaga orb (khaga-sun-3d.tsx) flying from the sidebar's
// Support button to the bottom-right corner, and the panel opens just above him. Clicking him opens a
// picker of his moods (happy, angry, funny, lovely, shining; kept in this browser); right-clicking him
// closes Support, and he flies back home to the button.
//
// Annotate turns the page into a picker: hover outlines an element, click pins a numbered note to it.
// Notes stay in this browser for the signed-in member until they attach them to a message. A note
// names its element only by its control name (aria-label, title, button, link or heading text),
// never by other page text, so customer content stays out of support messages.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { useFormatter, useNow, useTranslations } from "next-intl";
import {
  ArrowLeft, BookOpen, Check, ChevronRight, Copy, Home, MessageSquareText, MousePointerClick, Paperclip, Search, Send,
  Trash2, UserRound, X,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { setSupport, useSupport } from "./support-store";
import { SUPPORT_LIMITS } from "@/lib/support/support-input";
import { cn } from "@/lib/utils";
import { KHAGA_MOODS, KhagaSun3D, type KhagaMood } from "./khaga-sun-3d";
import { flyHome, flyIn, prefersReducedMotion } from "./khaga-flight";
import { useKhagaReactions } from "./khaga-reactions";
import {
  MAX_ANNOTATIONS, buildReport, describeElement, findElement, loadAnnotations, saveAnnotations, selectorFor, storageKey,
  toSupportAnnotations, type Annotation,
} from "./annotation-meta";
import {
  supportApi, type HelpArticleBody, type HelpResult, type SupportConversationView, type SupportMessageView, type SupportThread,
} from "./support-api";

// Everything Khaga Support draws carries this, so the picker never picks itself.
const OWN = "data-khaga-support";
const POLL_MS = 8_000;
/** At most 520 px tall, and never past the top of the window. */
const panelH = (a: { bottom: number }) => `min(520px, calc(100dvh - ${a.bottom + 16}px))`;
const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
/** Khaga, the small 3D orb in the bottom-right corner: his size, his corner gap and the gap up to the panel. */
const ORB = { size: 64, inset: 24, gap: 12 };
/** The panel shrinks back into Khaga this fast on close (studio.css .khaga-panel-leave); he leaves as it ends. */
const PANEL_LEAVE_MS = 180;
/** The mood the member picked for Khaga, kept in this browser. */
const MOOD_KEY = "bodhinox:khaga-mood";
const readMood = (): KhagaMood => {
  try {
    const stored = typeof window === "undefined" ? null : window.localStorage.getItem(MOOD_KEY);
    return (KHAGA_MOODS as readonly string[]).includes(stored ?? "") ? (stored as KhagaMood) : "happy";
  } catch { return "happy"; }
};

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

function useStoredAnnotations() {
  const { accountId, user } = useAuth();
  const key = accountId && user ? storageKey(accountId, user.id) : null;
  const [list, setList] = useState<Annotation[]>([]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once per member and workspace
    setList(key ? loadAnnotations(key) : []);
  }, [key]);
  const update = useCallback((next: (prev: Annotation[]) => Annotation[]) => {
    setList((prev) => {
      const value = next(prev);
      if (key) saveAnnotations(key, value);
      return value;
    });
  }, [key]);
  return [list, update] as const;
}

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

export function KhagaSupport() {
  const t = useTranslations("KhagaSupport");
  const pathname = usePathname();
  const { user } = useAuth();
  const [notes, updateNotes] = useStoredAnnotations();
  const { open } = useSupport();
  const setOpen = useCallback((value: boolean) => setSupport({ open: value }), []);
  const [annotating, setAnnotating] = useState(false);
  const [view, setView] = useState<View>({ kind: "home" });
  const [unread, setUnread] = useState(0);
  const [list, setList] = useState<SupportConversationView[] | null>(null);
  const [listError, setListError] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  const firstName = (user?.user_metadata?.full_name ?? "").trim().split(/\s+/)[0] ?? "";

  // The Support button's dot: once on load and on each page change (cheap), and with every list refresh.
  useEffect(() => {
    let live = true;
    supportApi.unread().then((r) => { if (live) setUnread(r.unread); }, () => { /* the dot can wait */ });
    return () => { live = false; };
  }, [pathname]);

  const refreshList = useCallback(() => {
    supportApi.list().then(
      (r) => { setList(r.conversations); setUnread(r.unread); setListError(false); },
      () => setListError(true),
    );
  }, []);
  usePoll(refreshList, POLL_MS, open && (view.kind === "home" || view.kind === "messages"));

  // Share the counts with the Support button.
  useEffect(() => { setSupport({ unread, notes: notes.length }); }, [unread, notes.length]);
  // Each time the panel opens it starts on Home. On desktop it sits above Khaga in the bottom-right corner;
  // fx/fy: how far the Support button is from him, the start (and end) of his flight.
  const [anchor, setAnchor] = useState<{ right: number; bottom: number; fx: number; fy: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- reset on open; the anchor below reads the button's layout */
    setView({ kind: "home" });
    const button = document.querySelector<HTMLElement>('[data-testid="khaga-launcher"]');
    const r = button?.getBoundingClientRect();
    if (!r || r.width === 0 || window.innerWidth < 1024) { setAnchor(null); return; }
    const centre = ORB.inset + ORB.size / 2;
    setAnchor({
      right: ORB.inset,
      bottom: ORB.inset + ORB.size + ORB.gap,
      fx: Math.round(r.left + r.width / 2 - (window.innerWidth - centre)),
      fy: Math.round(r.top + r.height / 2 - (window.innerHeight - centre)),
    });
  }, [open]);
  // Khaga flies out of the Support button each time the panel opens ("in") and back home ("out", then
  // gone) when it closes.
  // His flights are worked out in khaga-flight.ts; with reduced motion he simply appears and goes.
  const [robot, setRobot] = useState<"in" | "out" | null>(null);
  // While he lands, the panel's rows come in one after another (studio.css .khaga-panel-intro).
  const [intro, setIntro] = useState(false);
  // His mood, and whether its picker is open beside him.
  const [mood, setMood] = useState<KhagaMood>(readMood);
  const [moodOpen, setMoodOpen] = useState(false);
  const moodRef = useRef<HTMLDivElement>(null);
  const [robotFor, setRobotFor] = useState(open);
  if (robotFor !== open) {
    setRobotFor(open);
    setRobot(open ? "in" : robot && !prefersReducedMotion() ? "out" : null);
    setIntro(open);
    setMoodOpen(false);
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
    // Home once the panel has shrunk back into him; gone when he gets there.
    const flight = flyHome(el, { fx, fy }, PANEL_LEAVE_MS - 60);
    const done = () => setRobot((r) => (r === "out" ? null : r));
    if (flight) flight.onfinish = done;
    const backup = window.setTimeout(done, (flight ? 1200 : 0));
    return () => { window.clearTimeout(backup); if (flight) { flight.onfinish = null; flight.cancel(); } };
  }, [robot, fx, fy]);
  // Desktop only: on a phone the panel fills the screen.
  const showRobot = robot !== null && anchor !== null;

  // The mood picker: focus on his current mood; a click anywhere else closes it.
  useEffect(() => {
    if (!moodOpen) return;
    moodRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!moodRef.current?.contains(target) && !orbRef.current?.contains(target)) setMoodOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [moodOpen]);
  const pickMood = (next: KhagaMood) => {
    setMood(next);
    setMoodOpen(false);
    try { window.localStorage.setItem(MOOD_KEY, next); } catch { /* storage off: this visit only */ }
    // A quick happy pop as his face changes (the scale property, so his float carries on).
    if (!prefersReducedMotion())
      orbRef.current?.querySelector("svg")?.animate([{ scale: "1" }, { scale: "1.22" }, { scale: "1" }],
        { duration: 420, easing: "cubic-bezier(0.3, 1.6, 0.5, 1)" });
    orbRef.current?.focus();
  };

  // Shared so the button can tell while notes are being pinned.
  useEffect(() => { setSupport({ annotating }); }, [annotating]);
  useEffect(() => () => setSupport({ open: false, annotating: false }), []);

  const close = useCallback(() => {
    setOpen(false);
    // Back to the launcher when it is on screen (on phones the drawer has closed).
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

  const startAnnotating = () => { setOpen(false); setAnnotating(true); };

  return (
    <>
      {(open || (robot === "out" && anchor)) && (
        <div
          ref={panelRef}
          {...{ [OWN]: "" }}
          // Closing on desktop: it stays a moment to shrink back into Khaga, out of reach.
          inert={!open || undefined}
          aria-hidden={!open || undefined}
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
            open ? cn("khaga-panel-pop animate-in fade-in-0 duration-200 ease-out motion-reduce:animate-none", intro && "khaga-panel-intro") : "khaga-panel-leave",
            "lg:shadow-[0_24px_64px_-16px_rgb(0_0_0/0.35),0_6px_16px_-6px_rgb(0_0_0/0.15)] lg:ring-1 lg:ring-black/[0.06] dark:lg:ring-white/10",
          )}
        >
          {view.kind === "home" && (
            <HomeView
              firstName={firstName} list={list} listError={listError} notes={notes} pathname={pathname}
              onClose={close} onOpenThread={(id) => setView({ kind: "thread", id })} onAsk={() => setView({ kind: "thread", id: null })}
              onArticle={(id) => setView({ kind: "article", id, back: { kind: "home" } })} onAnnotate={startAnnotating}
              onRemoveNote={(id) => updateNotes((prev) => prev.filter((x) => x.id !== id))} onClearNotes={() => updateNotes(() => [])}
            />
          )}
          {view.kind === "messages" && (
            <MessagesView list={list} listError={listError} onClose={close} onRetry={refreshList}
              onOpenThread={(id) => setView({ kind: "thread", id })} onAsk={() => setView({ kind: "thread", id: null })} />
          )}
          {view.kind === "thread" && (
            <ThreadView
              key={view.id ?? "new"} id={view.id} initial={view.initial} notes={notes} onClose={close}
              onBack={() => { setView({ kind: "messages" }); refreshList(); }}
              onCreated={(id, initial) => setView({ kind: "thread", id, initial })}
              onSentNotes={(ids) => updateNotes((prev) => prev.filter((a) => !ids.includes(a.id)))}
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

      {showRobot && anchor && createPortal(
        // Khaga, the small 3D orb (khaga-sun-3d.tsx): he flies from the Support button to the bottom-right
        // corner (khaga-flight.ts), floats and blinks there with his eyes on the pointer, and flies back home
        // when the panel closes. On <body>, so the shell's raised-sheet frame never boxes him.
        <button
          ref={orbRef}
          type="button"
          {...{ [OWN]: "" }}
          data-testid="khaga-robot"
          data-state={robot}
          onClick={() => setMoodOpen((v) => !v)}
          onContextMenu={(e) => { e.preventDefault(); close(); }}
          aria-label={t("mood.label")}
          aria-haspopup="true"
          aria-expanded={moodOpen}
          aria-controls="khaga-mood-pick"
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

      {showRobot && robot === "in" && moodOpen && createPortal(
        // His moods, as little Khagas wearing each one, in a pill that springs out of him to the left.
        <div
          ref={moodRef}
          {...{ [OWN]: "" }}
          id="khaga-mood-pick"
          role="radiogroup"
          aria-label={t("mood.label")}
          data-testid="khaga-mood-pick"
          onKeyDown={(e) => {
            if (e.key === "Escape") { e.preventDefault(); setMoodOpen(false); orbRef.current?.focus(); }
          }}
          style={{ right: ORB.inset + ORB.size + 10, bottom: ORB.inset + (ORB.size - 56) / 2 }}
          className="khaga-mood-pick bg-card/95 fixed z-50 hidden h-14 items-center gap-1 rounded-full p-1.5 shadow-[0_12px_32px_-10px_rgb(0_0_0/0.35),0_2px_6px_-2px_rgb(0_0_0/0.12)] ring-1 ring-black/[0.06] backdrop-blur-md lg:flex dark:ring-white/10"
        >
          {KHAGA_MOODS.map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={m === mood}
              aria-label={t(`mood.${m}`)}
              title={t(`mood.${m}`)}
              data-testid={`khaga-mood-${m}`}
              onClick={() => pickMood(m)}
              className={cn(
                "grid size-11 place-items-center rounded-full transition-[background-color,scale] duration-200 ease-out hover:scale-110 hover:bg-muted active:scale-95 motion-reduce:transition-none",
                m === mood && "bg-primary/10 ring-primary/40 ring-2",
                FOCUS,
              )}
            >
              <KhagaSun3D mood={m} className="pointer-events-none size-9" />
            </button>
          ))}
        </div>,
        document.body,
      )}

      {annotating && (
        <AnnotateLayer
          pathname={pathname}
          notes={notes.filter((a) => a.path === pathname)}
          numberOf={(id) => notes.findIndex((a) => a.id === id) + 1}
          full={notes.length >= MAX_ANNOTATIONS}
          onAdd={(a) => updateNotes((prev) => [...prev, a])}
          onRemove={(id) => updateNotes((prev) => prev.filter((x) => x.id !== id))}
          onDone={() => { setAnnotating(false); setView({ kind: "home" }); setOpen(true); }}
        />
      )}
    </>
  );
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
            {c.authorName ? `${c.authorName} · ` : ""}{c.previewNotice ? t(`notice.${c.previewNotice}`) : c.preview}
          </span>
          <StatusBadge c={c} />
        </span>
      </span>
    </button>
  );
}

function HomeView({ firstName, list, listError, notes, pathname, onClose, onOpenThread, onAsk, onArticle, onAnnotate, onRemoveNote, onClearNotes }: {
  firstName: string; list: SupportConversationView[] | null; listError: boolean; notes: Annotation[]; pathname: string;
  onClose: () => void; onOpenThread: (id: string) => void; onAsk: () => void; onArticle: (id: string) => void;
  onAnnotate: () => void; onRemoveNote: (id: string) => void; onClearNotes: () => void;
}) {
  const t = useTranslations("KhagaSupport");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<HelpResult[] | null>(null);
  const [searchError, setSearchError] = useState(false);
  const [copied, setCopied] = useState(false);
  const recent = list?.find((c) => c.own) ?? null;
  const report = useMemo(() => (notes.length ? buildReport(notes, t("reportHeading")) : ""), [notes, t]);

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

        {/* Ask and Annotate as one grouped card; pinned notes list under Annotate. */}
        <div className={cn(CARD, "divide-border/70 divide-y overflow-hidden")}>
          <button type="button" onClick={onAsk} data-testid="khaga-ask"
            className={cn("hover:bg-muted/40 flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors", FOCUS)}>
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-semibold">{t("ask")}</span>
              <span className="text-muted-foreground block text-[12px] lg:truncate">{t("askHint")}</span>
            </span>
            <Send className="text-primary size-[18px] shrink-0" />
          </button>
          <button type="button" onClick={onAnnotate} disabled={notes.length >= MAX_ANNOTATIONS}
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
              <ol className="slim-scroll max-h-32 space-y-0.5 overflow-y-auto px-2 pb-2">
                {notes.map((a, i) => (
                  <li key={a.id} className="hover:bg-muted/60 group/note flex items-start gap-2.5 rounded-xl px-2 py-2">
                    <span className="bg-primary text-primary-foreground mt-0.5 grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold tabular-nums">{i + 1}</span>
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-3 block text-[13px] leading-snug whitespace-pre-line">{a.note}</span>
                      <span className="text-muted-foreground mt-0.5 block truncate text-[11px]">{a.path === pathname ? t("thisPage") : a.path} · {a.element}</span>
                    </span>
                    <button type="button" onClick={() => onRemoveNote(a.id)} aria-label={t("remove")} title={t("remove")}
                      className={cn("text-muted-foreground hover:bg-muted hover:text-foreground grid size-7 shrink-0 place-items-center rounded-full opacity-60 transition group-hover/note:opacity-100 focus-visible:opacity-100", FOCUS)}>
                      <Trash2 className="size-3.5" />
                    </button>
                  </li>
                ))}
              </ol>
              <div className="border-border/70 grid grid-cols-2 gap-2 border-t p-3">
                <button type="button" onClick={copyReport}
                  className={cn("bg-muted hover:bg-muted/70 flex h-9 items-center justify-center gap-1.5 rounded-xl text-[13px] font-medium transition-colors", FOCUS)}>
                  {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                  {copied ? t("copied") : t("copy")}
                </button>
                <button type="button" onClick={onAsk}
                  className={cn("bg-primary text-primary-foreground hover:bg-primary/90 flex h-9 items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold transition-colors", FOCUS)}>
                  <Send className="size-4" />
                  {t("sendNotes")}
                </button>
              </div>
            </div>
          )}
        </div>

        <section className={cn(CARD, "p-1.5")} aria-label={t("searchLabel")}>
          <label className="bg-muted flex items-center gap-2 rounded-xl px-3">
            <Search className="text-muted-foreground size-4 shrink-0" />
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

function MessageBubble({ m, onArticle }: { m: SupportMessageView; onArticle: (id: string) => void }) {
  const t = useTranslations("KhagaSupport");
  const member = m.author === "member";
  return (
    <li className={cn("flex max-w-[88%] flex-col gap-1", member ? "items-end self-end" : "items-start self-start")} data-testid={`khaga-message-${m.author}`}>
      {!member && (
        <span className="text-muted-foreground flex items-center gap-1.5 text-[11px]">
          {m.author === "khaga" ? <KhagaIcon character="support" className="size-4" /> : <UserRound className="size-3.5" />}
          {t(`author.${m.author}`)}
        </span>
      )}
      <p className={cn("rounded-[20px] px-3.5 py-2 text-[14px] leading-snug whitespace-pre-line break-words",
        member ? "bg-primary text-primary-foreground rounded-br-md" : "bg-muted rounded-bl-md")}>
        {m.notice ? t(`notice.${m.notice}`) : m.body}
      </p>
      {m.annotations && (
        <span className="text-muted-foreground flex items-center gap-1 text-[11px]"><Paperclip className="size-3" />{t("attachedNotes", { count: m.annotations.length })}</span>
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

function ThreadView({ id, initial, notes, onClose, onBack, onCreated, onSentNotes, onArticle, onSeen }: {
  id: string | null; initial?: SupportThread; notes: Annotation[]; onClose: () => void; onBack: () => void;
  onCreated: (id: string, thread: SupportThread) => void;
  onSentNotes: (ids: string[]) => void; onArticle: (id: string) => void; onSeen: () => void;
}) {
  const t = useTranslations("KhagaSupport");
  const [thread, setThread] = useState<SupportThread | null>(initial ?? null);
  const [loadError, setLoadError] = useState(false);
  const [draft, setDraft] = useState("");
  const [attach, setAttach] = useState(notes.length > 0 && id === null);
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One id per message being written, so a retried send after a lost answer lands once.
  const clientRef = useRef<string>(crypto.randomUUID());
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const accept = useCallback((next: SupportThread) => {
    setThread(next);
    setLoadError(false);
    if (next.conversation.unread) {
      supportApi.act(next.conversation.id, "seen").then((r) => { setThread(r.thread); onSeen(); }, () => undefined);
    }
  }, [onSeen]);

  const refresh = useCallback(() => {
    if (!id) return;
    supportApi.thread(id).then(accept, () => setLoadError(true));
  }, [id, accept]);
  usePoll(refresh, POLL_MS, id !== null);

  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [thread?.messages.length, sending]);

  const conversation = thread?.conversation ?? null;
  const own = id === null || conversation?.own === true;
  const status = conversation?.status ?? "bot";

  async function send(event?: React.FormEvent) {
    event?.preventDefault();
    const message = draft.trim();
    if (!message || sending) return;
    const attached = attach && notes.length > 0 ? notes : [];
    setSending(message);
    setError(null);
    try {
      const annotations = attached.length ? toSupportAnnotations(attached) : null;
      if (id === null) {
        const r = await supportApi.start(message, annotations, clientRef.current);
        clientRef.current = crypto.randomUUID();
        setDraft("");
        if (attached.length) onSentNotes(attached.map((a) => a.id));
        onCreated(r.id, r.thread);
      } else {
        const r = await supportApi.send(id, message, annotations, clientRef.current);
        clientRef.current = crypto.randomUUID();
        setDraft("");
        setAttach(false);
        if (attached.length) onSentNotes(attached.map((a) => a.id));
        setThread(r.thread);
      }
    } catch {
      // The draft and its id stay, so sending again cannot post it twice.
      setError(t("sendFailed"));
    } finally {
      setSending(null);
    }
  }

  async function act(action: "handoff" | "resolve") {
    if (!id || busy) return;
    setBusy(true);
    setError(null);
    try {
      setThread((await supportApi.act(id, action)).thread);
    } catch {
      setError(t("actionFailed"));
    } finally {
      setBusy(false);
    }
  }

  const messages = thread?.messages ?? [];
  const hasKhagaAnswer = messages.some((m) => m.author === "khaga");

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
          <span className="text-muted-foreground block truncate text-[11px]">
            {conversation?.handedOff ? t("teamReplies") : t("khagaReplies")}
          </span>
        </span>
        {conversation && own && status !== "resolved" && (
          <button type="button" onClick={() => act("resolve")} disabled={busy}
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
            {messages.map((m) => <MessageBubble key={m.id} m={m} onArticle={onArticle} />)}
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
            <div ref={endRef} />
          </ol>
        )}
      </div>

      {own && conversation && status === "bot" && hasKhagaAnswer && !sending && (
        <div className="shrink-0 px-4 pb-2">
          <button type="button" onClick={() => act("handoff")} disabled={busy} data-testid="khaga-handoff"
            className={cn("bg-card hover:bg-muted/60 flex w-full items-center justify-center gap-2 rounded-full py-2 text-[13px] font-semibold ring-1 ring-black/[0.08] disabled:opacity-50 dark:ring-white/15", FOCUS)}>
            <UserRound className="size-4" />{t("handoff")}
          </button>
        </div>
      )}
      {conversation && status === "resolved" && own && (
        <p className="text-muted-foreground shrink-0 px-4 pb-2 text-center text-[12px]">{t("resolvedHint")}</p>
      )}
      {error && <p role="alert" className="text-destructive shrink-0 px-4 pb-2 text-[12px]">{error}</p>}

      {own ? (
        <form onSubmit={send} className="border-border/70 shrink-0 border-t p-3">
          {notes.length > 0 && (
            <label className="text-muted-foreground mb-2 flex cursor-pointer items-center gap-2 text-[12px]">
              <input type="checkbox" checked={attach} onChange={(e) => setAttach(e.target.checked)} className="accent-primary size-4" />
              <Paperclip className="size-3.5" />{t("attachNotes", { count: notes.length })}
            </label>
          )}
          <div className="bg-muted flex items-end gap-2 rounded-[22px] py-1.5 pr-1.5 pl-4">
            <textarea
              ref={inputRef}
              rows={1}
              value={draft}
              maxLength={SUPPORT_LIMITS.message}
              placeholder={status === "bot" ? t("placeholderKhaga") : t("placeholderTeam")}
              aria-label={t("messageLabel")}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
              className="placeholder:text-muted-foreground slim-scroll max-h-32 min-h-9 flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-snug outline-none [field-sizing:content]"
            />
            <button type="submit" disabled={!draft.trim() || !!sending} aria-label={t("send")} title={t("send")}
              className={cn("bg-primary text-primary-foreground grid size-9 shrink-0 place-items-center rounded-full transition-opacity disabled:opacity-40", FOCUS)}>
              <Send className="size-4" />
            </button>
          </div>
        </form>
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

function AnnotateLayer({ pathname, notes, numberOf, full, onAdd, onRemove, onDone }: {
  pathname: string;
  notes: Annotation[];
  numberOf: (id: string) => number;
  full: boolean;
  onAdd: (a: Annotation) => void;
  onRemove: (id: string) => void;
  onDone: () => void;
}) {
  const t = useTranslations("KhagaSupport");
  const [hover, setHover] = useState<{ el: Element; box: Box } | null>(null);
  const [draft, setDraft] = useState<{ el: Element; box: Box; note: string } | null>(null);
  // Re-measures pins and outlines when the page scrolls or resizes.
  const [, setTick] = useState(0);
  const frame = useRef(0);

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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (draft) setDraft(null);
      else onDone();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draft, onDone]);

  const save = () => {
    if (!draft || !draft.note.trim()) return;
    onAdd({
      id: crypto.randomUUID(),
      path: pathname,
      selector: selectorFor(draft.el),
      element: describeElement(draft.el),
      note: draft.note.trim().slice(0, SUPPORT_LIMITS.annotationNote),
      createdAt: new Date().toISOString(),
    });
    setDraft(null);
  };

  // Where the note card goes: under the element when there is room, else above it.
  const card = draft && (() => {
    const width = Math.min(300, window.innerWidth - 24);
    const left = Math.min(Math.max(12, draft.box.left), window.innerWidth - width - 12);
    const below = draft.box.top + draft.box.height + 10;
    const top = below + 190 < window.innerHeight ? below : Math.max(12, draft.box.top - 200);
    return { width, left, top };
  })();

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
          if (draft) { setDraft(null); return; }
          if (full) return;
          const el = pickAt(e.clientX, e.clientY);
          if (el) { setDraft({ el, box: boxOf(el), note: "" }); setHover(null); }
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
        return (
          <div className="pointer-events-none fixed z-[92]" style={{ top: b.top - 3, left: b.left - 3, width: b.width + 6, height: b.height + 6 }}>
            <div className="border-primary bg-primary/[0.08] absolute inset-0 rounded-lg border-2 shadow-[0_0_0_4px_color-mix(in_oklab,var(--primary)_18%,transparent)]" />
            {!draft && (
              <span className="bg-foreground text-background absolute -top-6 left-0 max-w-[260px] truncate rounded-md px-1.5 py-0.5 text-[11px] font-medium shadow">
                {describeElement(target.el)}
              </span>
            )}
          </div>
        );
      })()}

      {/* The note being written. */}
      {draft && card && (
        <form
          onSubmit={(e) => { e.preventDefault(); save(); }}
          onClick={(e) => e.stopPropagation()}
          className="bg-popover text-popover-foreground fixed z-[94] rounded-2xl p-3 shadow-[0_18px_50px_-12px_rgb(0_0_0/0.35),0_4px_12px_-4px_rgb(0_0_0/0.15)] ring-1 ring-black/[0.06] dark:ring-white/10"
          style={{ top: card.top, left: card.left, width: card.width }}
        >
          <div className="mb-2 flex items-center gap-2">
            <KhagaIcon character="support" className="size-5" />
            <span className="text-muted-foreground min-w-0 flex-1 truncate text-[12px]">{describeElement(draft.el)}</span>
          </div>
          <textarea
            autoFocus
            rows={3}
            value={draft.note}
            maxLength={SUPPORT_LIMITS.annotationNote}
            placeholder={t("notePlaceholder")}
            aria-label={t("noteLabel")}
            onChange={(e) => setDraft({ ...draft, note: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); } }}
            className={cn("bg-muted placeholder:text-muted-foreground block w-full resize-none rounded-xl px-3 py-2 text-[13px] leading-snug", FOCUS)}
          />
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <button type="button" onClick={() => setDraft(null)}
              className={cn("hover:bg-muted h-8 rounded-lg px-3 text-[13px] font-medium transition-colors", FOCUS)}>
              {t("cancel")}
            </button>
            <button type="submit" disabled={!draft.note.trim()}
              className={cn("bg-primary text-primary-foreground hover:bg-primary/90 h-8 rounded-lg px-3 text-[13px] font-semibold transition-colors disabled:opacity-50", FOCUS)}>
              {t("save")}
            </button>
          </div>
        </form>
      )}

      {/* The annotate toolbar. */}
      <div className="fixed top-3 left-1/2 z-[95] flex max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-2 rounded-full bg-neutral-900/90 py-1.5 pr-1.5 pl-2 text-white shadow-[0_12px_32px_-8px_rgb(0_0_0/0.45)] ring-1 ring-white/10 backdrop-blur">
        <KhagaIcon character="support" className="size-6" />
        <span className="min-w-0 truncate text-[13px] font-medium">
          {full ? t("full") : draft ? t("writing") : t("pickHint")}
        </span>
        {notes.length > 0 && (
          <span className="rounded-full bg-white/15 px-2 py-0.5 text-[11px] font-semibold tabular-nums">{notes.length}</span>
        )}
        <button type="button" onClick={onDone}
          className="flex h-7 shrink-0 items-center gap-1 rounded-full bg-white px-3 text-[12px] font-semibold text-neutral-900 transition-colors outline-none hover:bg-white/90 focus-visible:ring-2 focus-visible:ring-white/60">
          <Check className="size-3.5" />
          {t("done")}
        </button>
      </div>
    </div>
  );
}
