"use client";

// Khaga Support's annotate bar: the dark pill at the top of the page while the member pins notes.
// It says what to do ("Click anything to add a note", "2 notes · Click to add another"), has Done, and,
// once a note is saved, Send. Send opens a small box in the same place that says where the notes go
// (straight to the team as a ticket, or Khaga first for questions) with one optional line; its Send
// sends them (note-send.ts). The member can drag the pill anywhere (or move it with the arrow keys on
// its grip); it stays inside the window and keeps its place for the tab's session (sessionStorage,
// position only). Everything here carries data-khaga-support, so the picker never picks it and
// screenshots leave it out.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Check, GripVertical, Loader2, Send } from "lucide-react";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { cn } from "@/lib/utils";
import type { NotesRoute } from "./note-send";
import { TestCaseField, type TestCaseControl } from "./test-case-field";

export type PillPos = { x: number; y: number };
const KEY = "khaga-support:annotate-pill";
const EXTRA_MAX = 300;
const STEP = 16;
const BIG_STEP = 64;
const THRESHOLD = 4;

/** Keeps the pill inside the window: x in [margin, vw - width - margin], y likewise; margin when it is wider. */
export function clampPill(pos: PillPos, size: { width: number; height: number }, viewport: { width: number; height: number }, margin = 8): PillPos {
  const maxX = viewport.width - size.width - margin;
  const maxY = viewport.height - size.height - margin;
  return {
    x: maxX < margin ? margin : Math.min(Math.max(pos.x, margin), maxX),
    y: maxY < margin ? margin : Math.min(Math.max(pos.y, margin), maxY),
  };
}

function readSaved(): PillPos | null {
  try {
    const v = JSON.parse(window.sessionStorage.getItem(KEY) ?? "null") as unknown;
    if (v && typeof v === "object" && Number.isFinite((v as PillPos).x) && Number.isFinite((v as PillPos).y)) {
      return { x: (v as PillPos).x, y: (v as PillPos).y };
    }
  } catch { /* storage off or a bad value: start in the default place */ }
  return null;
}

function save(pos: PillPos) {
  try { window.sessionStorage.setItem(KEY, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) })); } catch { /* not kept */ }
}

const viewportNow = () => ({ width: window.innerWidth, height: window.innerHeight });

export function AnnotatePill({ count, pending, full, writing, route, state, error, testCase = null, onSend, onDone }: {
  /** Saved notes on every page. */
  count: number;
  /** A note is still saving. */
  pending: boolean;
  full: boolean;
  /** A note card is open. */
  writing: boolean;
  route: NotesRoute;
  state: "idle" | "sending" | "error";
  error: string | null;
  /** The test case field (internal testing workspaces, with a bug note), or null. */
  testCase?: TestCaseControl | null;
  /** Sends the notes with the extra line and the checked test case id (null: none). */
  onSend: (extra: string, testCaseId: string | null) => void;
  onDone: () => void;
}) {
  const t = useTranslations("KhagaSupport");
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<PillPos | null>(() => (typeof window === "undefined" ? null : readSaved()));
  const [box, setBox] = useState(false);
  const [extra, setExtra] = useState("");
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; px: number; py: number; x: number; y: number; moved: boolean } | null>(null);
  const sending = state === "sending";
  const boxOpen = box && count > 0;

  const clampNow = useCallback((p: PillPos) => {
    const r = ref.current?.getBoundingClientRect();
    return clampPill(p, { width: r?.width ?? 0, height: r?.height ?? 0 }, viewportNow());
  }, []);

  // Re-clamp after any render that changes the pill's size (the send box is larger) and on resize.
  useLayoutEffect(() => {
    if (!pos) return;
    const next = clampNow(pos);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- keep the measured pill inside the window
    if (next.x !== pos.x || next.y !== pos.y) setPos(next);
  }, [pos, clampNow, boxOpen, count, pending, full, writing, state, error, testCase?.status]);
  useEffect(() => {
    const onResize = () => setPos((p) => (p ? clampNow(p) : p));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clampNow]);

  // Escape closes the send box first. Registered once, so it runs before the layer's own Escape listener.
  const boxRef = useRef(boxOpen);
  useEffect(() => { boxRef.current = boxOpen && !sending; }, [boxOpen, sending]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !boxRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      setBox(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const here = (): PillPos => {
    const r = ref.current?.getBoundingClientRect();
    return pos ?? { x: r?.left ?? 0, y: r?.top ?? 0 };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element).closest("button, input, textarea, a")) return;
    const start = here();
    drag.current = { id: e.pointerId, px: e.clientX, py: e.clientY, x: start.x, y: start.y, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    if (!d.moved && Math.hypot(dx, dy) < THRESHOLD) return;
    if (!d.moved) { d.moved = true; setDragging(true); }
    setPos(clampNow({ x: d.x + dx, y: d.y + dy }));
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (d.moved) save(clampNow({ x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py }));
  };

  const onGripKey = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const step = e.shiftKey ? BIG_STEP : STEP;
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!move) return;
    e.preventDefault();
    const start = here();
    const next = clampNow({ x: start.x + move[0], y: start.y + move[1] });
    setPos(next);
    save(next);
  };

  const send = () => { if (!sending && count > 0 && !testCase?.blocks) onSend(extra, testCase?.sendId ?? null); };
  const sendWithout = () => { if (!sending && count > 0) { testCase?.clear(); onSend(extra, null); } };
  const quiet = "flex h-7 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-white/60 disabled:opacity-50";
  const primary = cn(quiet, "bg-white text-neutral-900 hover:bg-white/90");
  const ghost = cn(quiet, "text-white/85 hover:bg-white/10 hover:text-white");

  const grip = (
    <button type="button" aria-label={t("movePill")} title={t("movePill")} data-testid="khaga-pill-grip" onKeyDown={onGripKey}
      className="grid h-7 w-4 shrink-0 cursor-grab place-items-center rounded text-white/50 outline-none hover:text-white/80 focus-visible:ring-2 focus-visible:ring-white/60">
      <GripVertical className="size-4" />
    </button>
  );

  return (
    <div
      ref={ref}
      data-khaga-support=""
      data-testid="khaga-annotate-bar"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      style={pos ? { left: pos.x, top: pos.y, touchAction: "none" } : { touchAction: "none" }}
      className={cn(
        "fixed z-[95] bg-neutral-900/90 text-white shadow-[0_12px_32px_-8px_rgb(0_0_0/0.45)] ring-1 ring-white/10 backdrop-blur select-none",
        pos ? "" : "top-3 left-1/2 -translate-x-1/2",
        dragging ? "cursor-grabbing" : "cursor-grab",
        boxOpen ? "w-[min(360px,calc(100vw-24px))] rounded-2xl p-3" : "flex max-w-[calc(100vw-24px)] items-center gap-2 rounded-full py-1.5 pr-1.5 pl-1",
      )}
    >
      {boxOpen ? (
        <form data-testid="khaga-note-send" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <div className="flex items-center gap-2">
            {grip}
            <KhagaIcon character="support" className="size-6" />
            <p className="min-w-0 flex-1 truncate text-[14px] font-semibold">{t("noteSend.title", { count })}</p>
          </div>
          <p className="mt-1 pl-6 text-[12px] leading-snug text-white/70">{route === "team" ? t("noteSend.toTeam") : t("noteSend.toKhaga")}</p>
          <input
            autoFocus
            value={extra}
            maxLength={EXTRA_MAX}
            disabled={sending}
            onChange={(e) => setExtra(e.target.value)}
            placeholder={t("noteSend.extraPlaceholder")}
            aria-label={t("noteSend.extraLabel")}
            className="mt-2 block h-9 w-full cursor-text rounded-xl bg-white/10 px-3 text-[13px] text-white outline-none placeholder:text-white/45 focus-visible:ring-2 focus-visible:ring-white/40 disabled:opacity-60"
          />
          {testCase && <TestCaseField control={testCase} tone="dark" disabled={sending} onSkip={sendWithout} />}
          {state === "error" && error && <p role="alert" className="mt-1.5 text-[12px] leading-snug text-red-300">{error}</p>}
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <button type="button" onClick={() => setBox(false)} disabled={sending} className={ghost}>{t("back")}</button>
            <button type="submit" disabled={sending || !!testCase?.blocks} data-testid="khaga-note-send-submit" className={primary}>
              {sending ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
              {sending ? t("noteSend.sending") : t("send")}
            </button>
          </div>
        </form>
      ) : (
        <>
          {grip}
          <KhagaIcon character="support" className="size-6" />
          <span className="min-w-0 truncate text-[13px] font-medium">
            {full ? t("full") : writing ? t("writing") : count > 0 ? `${t("notes", { count })} · ${t("pickMore")}` : t("pickHint")}
          </span>
          <button type="button" onClick={onDone} className={count > 0 && !writing ? ghost : primary}>
            {!(count > 0 && !writing) && <Check className="size-3.5" />}
            {t("done")}
          </button>
          {count > 0 && !writing && (
            <button type="button" onClick={() => setBox(true)} disabled={pending} data-testid="khaga-annotate-send" className={primary}>
              {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
              {pending ? t("saving") : t("send")}
            </button>
          )}
        </>
      )}
    </div>
  );
}
