"use client";

// AI conversation summary for staff (Phase 13). Shown only when the
// workspace turned summaries on and the member may use them. The output is
// staff-facing text, rendered as plain text (never HTML or markdown), and is
// never sent to the customer.

import { useCallback, useState, useSyncExternalStore } from "react";
import { AlertTriangle, FileText, Loader2, StickyNote, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { NOTE_BODY_MAX } from "@/components/inbox/notes/notes-composer";
import { reasonKey } from "./use-ai-assist";

export interface SummaryView {
  summary: string;
  openQuestions: string[];
  nextSteps: string[];
  dataAsOf: string;
  sensitive: string[];
}

type PanelState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "done"; view: SummaryView }
  | { kind: "error"; reason: string | null };

export function parseSummary(body: unknown): SummaryView | null {
  const b = body as Partial<SummaryView> & { ok?: boolean } | null;
  if (!b || b.ok !== true || typeof b.summary !== "string") return null;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    summary: b.summary,
    openQuestions: list(b.openQuestions),
    nextSteps: list(b.nextSteps),
    dataAsOf: typeof b.dataAsOf === "string" ? b.dataAsOf : "",
    sensitive: list(b.sensitive),
  };
}

// One summary per conversation, shared by the button (Khaga section of the contact panel) and the
// result (AiSummaryDock, full width at the bottom of the conversation, where it can be read).
const IDLE: PanelState = { kind: "idle" };
const summaries = new Map<string, PanelState>();
const listeners = new Set<() => void>();
function setSummary(conversationId: string, state: PanelState) {
  if (state.kind === "idle") summaries.delete(conversationId); else summaries.set(conversationId, state);
  listeners.forEach((l) => l());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function useSummary(conversationId: string): PanelState {
  return useSyncExternalStore(subscribe, () => summaries.get(conversationId) ?? IDLE, () => IDLE);
}

export function AiSummaryPanel({ conversationId, embedded = false }: { conversationId: string; /** Inside the contact panel: no own border or padding. */ embedded?: boolean }) {
  const t = useTranslations("AiAssist");
  const state = useSummary(conversationId);

  const run = useCallback(async () => {
    setSummary(conversationId, { kind: "loading" });
    try {
      const res = await authFetch("/api/ai/assist/summary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId }),
      });
      const body = await res.json().catch(() => null);
      const view = parseSummary(body);
      setSummary(conversationId, view ? { kind: "done", view } : { kind: "error", reason: typeof body?.reason === "string" ? body.reason : null });
    } catch {
      setSummary(conversationId, { kind: "error", reason: null });
    }
  }, [conversationId]);

  // The result shows below the conversation (AiSummaryDock); here only the button and where to look.
  if (state.kind === "done") return (
    <>
      <AiSummaryPanelView state={IDLE} onRun={run} onClose={() => setSummary(conversationId, IDLE)} embedded={embedded} />
      <p className="text-muted-foreground pb-1 text-[11px]">{t("summaryBelow")}</p>
    </>
  );
  return <AiSummaryPanelView state={state} onRun={run} onClose={() => setSummary(conversationId, IDLE)} embedded={embedded} />;
}

/** Saves a note on the chat; resolves true when saved. */
type AddNote = (body: string) => Promise<boolean>;

/** The finished summary, full width above the composer; nothing until one is asked for. Saved as a note, it closes: the note is in the thread. */
export function AiSummaryDock({ conversationId, onAddNote }: { conversationId: string; /** Left out for members who cannot write notes. */ onAddNote?: AddNote }) {
  const state = useSummary(conversationId);
  if (state.kind !== "done") return null;
  return (
    <div className="max-h-[40dvh] shrink-0 overflow-y-auto">
      <AiSummaryPanelView state={state} onRun={() => {}} onClose={() => setSummary(conversationId, IDLE)} onAddNote={onAddNote} />
    </div>
  );
}

export function AiSummaryPanelView({ state, onRun, onClose, onAddNote, embedded = false }: { state: PanelState; onRun: () => void; onClose: () => void; onAddNote?: AddNote; embedded?: boolean }) {
  const t = useTranslations("AiAssist");
  const tFallback = useTranslations("AiFallback");
  const { formatDate } = useWorkspaceTime();
  const [saving, setSaving] = useState(false);
  /** The summary as plain text, under the same headings it is read with. */
  const noteText = (view: SummaryView) => [
    t("summaryTitle"),
    ...(view.sensitive.length > 0 ? [t("sensitiveBanner")] : []),
    view.summary,
    ...([["openQuestions", view.openQuestions], ["nextSteps", view.nextSteps]] as const)
      .flatMap(([key, items]) => (items.length > 0 ? ["", t(key), ...items.map((item) => `• ${item}`)] : [])),
  ].join("\n").slice(0, NOTE_BODY_MAX);
  const addNote = async (view: SummaryView) => {
    setSaving(true);
    const saved = await onAddNote?.(noteText(view));
    setSaving(false);
    if (saved) onClose();
  };
  const message = (reason: string | null) => {
    const k = reasonKey(reason);
    return k.ns === "AiFallback" ? tFallback(k.key) : t(k.key);
  };

  return (
    <div className={embedded ? "pt-1 pb-1" : "border-border border-t px-4 py-2"} data-ai-summary>
      {state.kind !== "done" && (
        <div className={embedded ? "space-y-1.5" : "flex items-center gap-2"}>
          <Button
            variant="ghost"
            size="sm"
            className={embedded
              ? "h-8 w-full gap-1.5 rounded-lg bg-transparent text-[12px] font-medium text-orange-800 ring-1 ring-orange-200/80 hover:bg-orange-100 hover:text-orange-900 dark:bg-orange-500/10 dark:text-orange-200 dark:ring-orange-500/25 dark:hover:bg-orange-500/15"
              : "h-7 gap-1.5 px-2 text-xs"}
            disabled={state.kind === "loading"}
            onClick={onRun}
          >
            {state.kind === "loading" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileText className="h-3.5 w-3.5" />}
            {state.kind === "loading" ? t("summarizing") : t("summarize")}
          </Button>
          {state.kind === "error" && <p role="status" className="text-muted-foreground min-w-0 text-xs break-words">{message(state.reason)}</p>}
        </div>
      )}
      {state.kind === "done" && (
        <section aria-label={t("summaryTitle")} className="khaga-reveal relative rounded-2xl rounded-ss-sm bg-orange-50/60 p-3 text-sm ring-1 ring-orange-200/70 dark:bg-orange-500/5 dark:ring-orange-500/20">
          <button type="button" aria-label={t("close")} onClick={onClose} className="text-muted-foreground hover:text-foreground absolute top-2 end-2">
            <X className="h-4 w-4" />
          </button>
          <p className="mb-1 text-xs font-semibold">{t("summaryTitle")}</p>
          {state.view.sensitive.length > 0 && (
            <p role="alert" className="mb-2 flex items-start gap-1.5 rounded-md bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {t("sensitiveBanner")}
            </p>
          )}
          <p className="customer-text whitespace-pre-wrap">{state.view.summary}</p>
          {state.view.openQuestions.length > 0 && (
            <>
              <p className="mt-2 text-xs font-semibold">{t("openQuestions")}</p>
              <ul className="list-disc ps-5">{state.view.openQuestions.map((q, i) => <li key={i}>{q}</li>)}</ul>
            </>
          )}
          {state.view.nextSteps.length > 0 && (
            <>
              <p className="mt-2 text-xs font-semibold">{t("nextSteps")}</p>
              <ul className="list-disc ps-5">{state.view.nextSteps.map((s, i) => <li key={i}>{s}</li>)}</ul>
            </>
          )}
          <p className="text-muted-foreground mt-2 text-[11px]">
            {t("reviewNote")}
            {state.view.dataAsOf && <> {t("dataAsOf", { time: formatDate(state.view.dataAsOf) })}</>}
          </p>
          {onAddNote && (
            <Button variant="outline" size="sm" className="mt-2 gap-1.5" disabled={saving} onClick={() => void addNote(state.view)}>
              {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <StickyNote className="size-3.5" aria-hidden />}
              {t("addAsNote")}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}
