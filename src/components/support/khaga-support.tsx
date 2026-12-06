"use client";

// Khaga Support: the in-product support messenger. The Khaga avatar sits on the right edge of every
// dashboard page and opens a panel (about 380 x 640; full screen on a phone) with two tabs:
//   Home      a greeting, the member's latest support conversation, "Ask a question" (Khaga answers
//             from the Bodhinox help first, then the team), "Search for help" over the help articles,
//             and "Annotate this page".
//   Messages  the member's support conversations; each opens its chat.
// In a chat, "Talk to a person" hands it to the Bodhinox team, who answer from the platform console.
// The panel polls while it is open (no realtime channel); the launcher's dot shows unseen replies.
//
// Annotate turns the page into a picker: hover outlines an element, click pins a numbered note to it.
// Notes stay in this browser for the signed-in member until they attach them to a message. A note
// names its element only by its control name (aria-label, title, button, link or heading text),
// never by other page text, so customer content stays out of support messages.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useFormatter, useNow, useTranslations } from "next-intl";
import {
  ArrowLeft, BookOpen, Check, ChevronRight, Copy, Home, MessageSquareText, MousePointerClick, Paperclip, Search, Send,
  Trash2, UserRound, X,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { KhagaSun3D } from "./khaga-sun-3d";
import { SUPPORT_LIMITS } from "@/lib/support/support-input";
import { cn } from "@/lib/utils";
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
const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

// Where the launcher sits: a side and a distance from the bottom, kept in this browser. People
// drag it anywhere; on release it snaps to the nearer side, and the panel opens on that side.
type LauncherSpot = { side: "left" | "right"; bottom: number };
const SPOT_KEY = "bodhinox:khaga-launcher-spot";
const SIZE = 56;
const EDGE = 20;
const clampBottom = (bottom: number) => Math.round(Math.min(Math.max(bottom, 12), window.innerHeight - SIZE - 12));

function useLauncherSpot() {
  const [spot, setSpot] = useState<LauncherSpot | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const start = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const justDragged = useRef(false);

  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(SPOT_KEY) ?? "null") as Partial<LauncherSpot> | null;
      if (saved && (saved.side === "left" || saved.side === "right") && typeof saved.bottom === "number") {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setSpot({ side: saved.side, bottom: clampBottom(saved.bottom) });
      }
    } catch { /* storage blocked: keep the corner */ }
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    start.current = { x: e.clientX, y: e.clientY, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const s = start.current;
    if (!s) return;
    if (!s.moved && Math.hypot(e.clientX - s.x, e.clientY - s.y) < 6) return;
    s.moved = true;
    setDrag({ x: e.clientX, y: e.clientY });
  };
  const onPointerUp = (e: React.PointerEvent<HTMLElement>) => {
    const s = start.current;
    start.current = null;
    if (!s?.moved) return;
    justDragged.current = true;
    const next: LauncherSpot = {
      side: e.clientX < window.innerWidth / 2 ? "left" : "right",
      bottom: clampBottom(window.innerHeight - e.clientY - SIZE / 2),
    };
    setDrag(null);
    setSpot(next);
    try { window.localStorage.setItem(SPOT_KEY, JSON.stringify(next)); } catch { /* storage blocked */ }
  };
  /** True once after a drag, so the click that ends a drag does not open the panel. */
  const swallowClick = () => {
    const was = justDragged.current;
    justDragged.current = false;
    return was;
  };

  const style: React.CSSProperties | undefined = drag
    ? { left: drag.x - SIZE / 2, top: drag.y - SIZE / 2, right: "auto", bottom: "auto", transition: "none", cursor: "grabbing" }
    : spot
      ? { [spot.side]: EDGE, [spot.side === "left" ? "right" : "left"]: "auto", bottom: spot.bottom }
      : undefined;
  return { spot, dragging: !!drag, style, swallowClick, handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp } };
}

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
  const [open, setOpen] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  const [view, setView] = useState<View>({ kind: "home" });
  const [unread, setUnread] = useState(0);
  const [list, setList] = useState<SupportConversationView[] | null>(null);
  const [listError, setListError] = useState(false);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const launcher = useLauncherSpot();
  const onLeft = launcher.spot?.side === "left";

  const firstName = (user?.user_metadata?.full_name ?? "").trim().split(/\s+/)[0] ?? "";

  // The launcher's dot: once on load and on each page change (cheap), and with every list refresh.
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

  const close = useCallback(() => {
    setOpen(false);
    launcherRef.current?.focus();
  }, []);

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
      <button
        ref={launcherRef}
        type="button"
        {...{ [OWN]: "" }}
        aria-label={unread ? t("openUnread", { count: unread }) : t("open")}
        aria-expanded={open}
        onClick={() => { if (launcher.swallowClick()) return; if (open) close(); else { setView({ kind: "home" }); setOpen(true); } }}
        {...launcher.handlers}
        style={launcher.style}
        data-testid="khaga-launcher"
        className={cn(
          // Support Khaga in the bottom corner (khaga-sun-3d.tsx, studio.css .khaga-orb): the 3D sun with
          // its headset floats and tilts over a soft ground shadow, with a warm halo behind; it rises in,
          // glows brighter on hover, and its eyes become a chevron while the panel is open. Drag it to
          // move it (useLauncherSpot); touch-none keeps a touch drag from scrolling the page.
          "khaga-orb group fixed right-3 bottom-3 z-[51] grid size-14 cursor-grab touch-none place-items-center rounded-full select-none sm:right-5 sm:bottom-5",
          launcher.dragging && "scale-110",
          "transition-transform duration-300 ease-out hover:-translate-y-0.5 hover:scale-105 active:scale-95 motion-reduce:transition-none motion-reduce:hover:transform-none",
          FOCUS,
          open && "max-sm:hidden",
          annotating && "hidden",
        )}
      >
        <span aria-hidden className="khaga-orb-glow" />
        <span aria-hidden className="khaga-orb-shadow" />
        <KhagaSun3D open={open} className="relative size-[54px]" />
        {/* "Ask Khaga" slides out to the left on hover (mouse only; never while open). */}
        {!open && (
          <span aria-hidden className={cn(
            "pointer-events-none absolute top-1/2 -translate-y-1/2 whitespace-nowrap rounded-full px-3 py-1.5 text-[12px] font-semibold",
            onLeft ? "left-[calc(100%+10px)]" : "right-[calc(100%+10px)]",
            "bg-white/90 text-foreground shadow-[0_6px_18px_-6px_rgb(0_0_0/0.25)] ring-1 ring-black/[0.06] backdrop-blur-xl dark:bg-[#1c1c1e]/95 dark:ring-white/10",
            onLeft ? "-translate-x-2" : "translate-x-2",
            "opacity-0 transition-[transform,opacity] duration-300 ease-out group-hover:translate-x-0 group-hover:opacity-100 pointer-coarse:hidden motion-reduce:transition-none",
            launcher.dragging && "hidden",
          )}>
            {t("askKhaga")}
          </span>
        )}
        {!open && (unread > 0 || notes.length > 0) && (
          <span
            data-testid="khaga-unread"
            className={cn("ring-background absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums ring-2",
              "animate-in zoom-in-0 duration-300",
              unread > 0 ? "bg-red-500 text-white" : "bg-primary text-primary-foreground")}
          >
                        <span className="relative">{unread > 0 ? unread : notes.length}</span>
          </span>
        )}
      </button>

      {open && (
        <div
          ref={panelRef}
          {...{ [OWN]: "" }}
          role="dialog"
          aria-label={t("title")}
          tabIndex={-1}
          data-testid="khaga-panel"
          style={launcher.spot ? ({ "--khaga-b": `${launcher.spot.bottom + SIZE + 12}px` } as React.CSSProperties) : undefined}
          className={cn(
            "bg-background text-foreground fixed z-50 flex flex-col overflow-hidden outline-none",
            "inset-0 sm:inset-auto sm:bottom-[var(--khaga-b,88px)] sm:h-[min(640px,calc(100dvh-var(--khaga-b,88px)-20px))] sm:w-[380px] sm:rounded-3xl",
            onLeft ? "sm:left-5 sm:origin-bottom-left" : "sm:right-5 sm:origin-bottom-right",
            "animate-in fade-in-0 duration-200 ease-out sm:zoom-in-90 sm:slide-in-from-bottom-3 motion-reduce:animate-none",
            "sm:shadow-[0_24px_64px_-16px_rgb(0_0_0/0.35),0_6px_16px_-6px_rgb(0_0_0/0.15)] sm:ring-1 sm:ring-black/[0.06] dark:sm:ring-white/10",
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
      <div className="from-primary/25 via-primary/10 to-background bg-gradient-to-b px-5 pt-5 pb-16">
        <div className="flex items-center gap-2">
          <KhagaIcon character="support" className="size-10" />
          <span className="flex-1" />
          <CloseButton onClose={onClose} light />
        </div>
        <h2 className="mt-6 text-[26px] leading-tight font-semibold tracking-tight">
          <span className="text-muted-foreground block">{firstName ? t("greeting", { name: firstName }) : t("greetingAnonymous")}</span>
          {t("headline")}
        </h2>
      </div>

      <div className="-mt-10 flex flex-col gap-3 px-4 pb-4">
        {recent && (
          <section className={cn(CARD, "p-1.5")} aria-label={t("recent")}>
            <h3 className="px-3 pt-2 text-[13px] font-semibold">{t("recent")}</h3>
            <ConversationRow c={recent} onOpen={() => onOpenThread(recent.id)} />
          </section>
        )}

        <button type="button" onClick={onAsk} data-testid="khaga-ask"
          className={cn(CARD, "hover:bg-muted/40 flex items-center gap-3 px-4 py-3.5 text-left transition-colors", FOCUS)}>
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-semibold">{t("ask")}</span>
            <span className="text-muted-foreground block text-[12px]">{t("askHint")}</span>
          </span>
          <Send className="text-primary size-5" />
        </button>

        <section className={cn(CARD, "p-2")} aria-label={t("searchLabel")}>
          <label className="bg-muted flex items-center gap-2 rounded-xl px-3">
            <Search className="text-muted-foreground size-4 shrink-0" />
            <input
              type="search"
              value={query}
              maxLength={200}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchLabel")}
              className="placeholder:text-muted-foreground h-10 min-w-0 flex-1 bg-transparent text-[14px] outline-none"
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

        <section className={cn(CARD, "overflow-hidden")} aria-label={t("annotate")}>
          <button type="button" onClick={onAnnotate} disabled={notes.length >= MAX_ANNOTATIONS}
            className={cn("hover:bg-muted/40 flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors disabled:opacity-50", FOCUS)}>
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-semibold">{t("annotate")}</span>
              <span className="text-muted-foreground block text-[12px]">{t("annotateHint")}</span>
            </span>
            <MousePointerClick className="text-primary size-5" />
          </button>
          {notes.length > 0 && (
            <div className="border-border/70 border-t">
              <div className="flex items-center px-4 pt-2.5 pb-1">
                <h3 className="text-muted-foreground flex-1 text-[11px] font-semibold tracking-wide uppercase">{t("notes", { count: notes.length })}</h3>
                <button type="button" onClick={onClearNotes}
                  className={cn("text-muted-foreground hover:text-destructive rounded-md px-1.5 py-0.5 text-[12px] transition-colors", FOCUS)}>
                  {t("clearAll")}
                </button>
              </div>
              <ol className="slim-scroll max-h-48 space-y-0.5 overflow-y-auto px-2 pb-2">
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
