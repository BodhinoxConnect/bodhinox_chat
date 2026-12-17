"use client";

// Polish in the inbox composer (v1.3-g, AI page > Assistant features > Polish): rewrites the member's typed
// message on request (grammar, shorter, simpler, friendlier, more formal, the brand tone, saved prompts) and
// puts it back into the box, with Undo. POST /api/ai/assist/rewrite; what is offered comes from GET on the
// same route. Nothing is sent here. Dictate adds speech to the draft through the browser (dictation.ts).

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Mic, Wand2 } from "lucide-react";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth/client";
import { BUILT_IN_ACTIONS, REWRITE_MAX_CHARS, type RewriteAction } from "@/lib/ai/assist/rewrite-rules";
import {
  DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { PanelIcon } from "../panel-icon";
import { speechRecognition, startDictation, type Dictation } from "./dictation";
import { reasonKey } from "./use-ai-assist";

export interface RewriteOffer {
  available: boolean;
  dictation: boolean;
  brandTone: boolean;
  prompts: { id: string; label: string }[];
}
export const NO_REWRITE: RewriteOffer = { available: false, dictation: false, brandTone: false, prompts: [] };

export function parseOffer(body: unknown): RewriteOffer {
  const value = body as { ok?: unknown; dictation?: unknown; brand_tone?: unknown; prompts?: unknown } | null;
  return {
    available: value?.ok === true,
    dictation: value?.dictation === true,
    brandTone: value?.brand_tone === true,
    prompts: Array.isArray(value?.prompts)
      ? value.prompts.filter((p) => typeof p?.id === "string" && typeof p?.label === "string").map((p) => ({ id: p.id, label: p.label })) : [],
  };
}

type Box = { conversationId: string; text: string };

/**
 * What to do with a rewrite (or an Undo) made for `asked` now that the composer holds `now`: use it only
 * when the text is untouched, say so when it changed, and stay quiet when another chat is open.
 */
export function settleRewrite(asked: Box, now: Box): "replace" | "changed" | "drop" {
  if (asked.conversationId !== now.conversationId) return "drop";
  return asked.text === now.text ? "replace" : "changed";
}

export interface RewriteState extends RewriteOffer {
  busy: boolean;
  canUndo: boolean;
  run: (action: RewriteAction, promptId?: string) => Promise<void>;
  undo: () => void;
}

/** Polish for the open conversation. `onDraft` puts a text into the composer. */
export function useAiRewrite({ conversationId, enabled, draft, onDraft }: {
  conversationId: string; enabled: boolean; draft: string; onDraft: (text: string) => void;
}): RewriteState {
  const t = useTranslations("AiStudio.rewrite");
  const tf = useTranslations("AiFallback");
  const ta = useTranslations("AiAssist");
  const [offer, setOffer] = useState<RewriteOffer>(NO_REWRITE);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<{ conversationId: string; before: string; after: string } | null>(null);
  // What the composer holds now, read when an answer or an Undo arrives (the menu has closed by then).
  const box = useRef({ conversationId, text: draft, onDraft });
  useEffect(() => { box.current = { conversationId, text: draft, onDraft }; }, [conversationId, draft, onDraft]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    authFetch("/api/ai/assist/rewrite", { cache: "no-store" })
      .then(async (res) => (res.ok ? parseOffer(await res.json()) : NO_REWRITE))
      .catch(() => NO_REWRITE)
      .then((value) => { if (!cancelled) setOffer(value); });
    return () => { cancelled = true; };
  }, [enabled]);

  const restore = useCallback((edit: { conversationId: string; before: string; after: string }) => {
    const outcome = settleRewrite({ conversationId: edit.conversationId, text: edit.after }, box.current);
    if (outcome === "replace") { box.current.onDraft(edit.before); setLast(null); }
    else if (outcome === "changed") toast.info(t("undoChanged"));
  }, [t]);

  const run = useCallback(async (action: RewriteAction, promptId?: string) => {
    const asked: Box = { conversationId: box.current.conversationId, text: box.current.text };
    setBusy(true);
    try {
      const res = await authFetch("/api/ai/assist/rewrite", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: asked.conversationId, action, text: asked.text.trim(), ...(promptId ? { promptId } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      const outcome = settleRewrite(asked, box.current);
      if (outcome === "drop") return;
      if (!res.ok || data.ok !== true || typeof data.text !== "string") {
        const key = reasonKey(typeof data.reason === "string" ? data.reason : null);
        toast.error(data.reason === "guard_blocked" ? t("blocked") : key.ns === "AiFallback" ? tf(key.key) : ta(key.key));
        return;
      }
      if (outcome === "changed") { toast.info(t("changed")); return; }
      const edit = { conversationId: asked.conversationId, before: asked.text, after: data.text };
      box.current.onDraft(edit.after);
      setLast(edit);
      toast.success(t("replaced"), { action: { label: t("undo"), onClick: () => restore(edit) } });
    } catch {
      toast.error(t("failed"));
    } finally {
      setBusy(false);
    }
  }, [restore, t, ta, tf]);

  return {
    ...(enabled ? offer : NO_REWRITE),
    busy,
    canUndo: last !== null && last.conversationId === conversationId && last.after === draft,
    run,
    undo: () => { if (last) restore(last); },
  };
}

/** The Polish sub-menu of the composer's + menu. */
export function RewriteMenuItems({ state, draft }: { state: RewriteState; draft: string }) {
  const t = useTranslations("AiStudio.rewrite");
  if (!state.available) return null;
  const length = draft.trim().length;
  const hint = !length ? t("needText") : length > REWRITE_MAX_CHARS ? t("tooLong", { max: REWRITE_MAX_CHARS }) : null;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={state.busy}>
        {state.busy ? <span className="flex size-6 items-center justify-center"><Loader2 className="size-3.5 animate-spin" /></span>
          : <PanelIcon icon={Wand2} tone="violet" className="size-6 rounded-md" />}
        {t("button")}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-w-72 border-border bg-popover">
        <DropdownMenuGroup>
          {hint && <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{hint}</DropdownMenuLabel>}
          {BUILT_IN_ACTIONS.map((action) => (
            <DropdownMenuItem key={action} disabled={hint !== null} onClick={() => void state.run(action)}>{t(`actions.${action}`)}</DropdownMenuItem>
          ))}
          {state.brandTone && <DropdownMenuItem disabled={hint !== null} onClick={() => void state.run("brand")}>{t("actions.brand")}</DropdownMenuItem>}
        </DropdownMenuGroup>
        {state.prompts.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              {state.prompts.map((p) => (
                <DropdownMenuItem key={p.id} disabled={hint !== null} onClick={() => void state.run("custom", p.id)}>
                  <span dir="auto" className="min-w-0 truncate">{p.label}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
        {state.canUndo && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={state.undo}>{t("undoItem")}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** Speech to the end of the draft. Nothing where the browser cannot, or while Polish is off. Give it a `key` per chat. */
export function DictateButton({ enabled, disabled, onText }: { enabled: boolean; disabled: boolean; onText: (phrase: string) => void }) {
  const t = useTranslations("AiStudio.rewrite");
  const [listening, setListening] = useState(false);
  const dictation = useRef<Dictation | null>(null);
  const emit = useRef(onText);
  useEffect(() => { emit.current = onText; }, [onText]);
  const off = !enabled || disabled;
  // Leaving the chat, or a box that can no longer be typed in, ends it at once.
  useEffect(() => () => { dictation.current?.dispose(); dictation.current = null; setListening(false); }, [off]);

  const Recogniser = enabled ? speechRecognition() : null;
  if (!Recogniser) return null;
  const toggle = () => {
    if (dictation.current) { dictation.current.stop(); return; }
    setListening(true);
    let ended = false;
    const started = startDictation(Recogniser, {
      lang: document.documentElement.lang || navigator.language,
      onText: (phrase) => emit.current(phrase),
      onEnd: () => { ended = true; dictation.current = null; setListening(false); },
      onError: (error) => { toast.error(t(error === "denied" ? "dictateDenied" : "dictateFailed")); },
    });
    if (!ended) dictation.current = started;
  };
  return (
    <button type="button" onClick={toggle} disabled={disabled} aria-pressed={listening}
      aria-label={listening ? t("dictateStop") : t("dictate")} title={listening ? t("dictateStop") : t("dictateHint")}
      className={cn("inline-flex size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-lg p-0 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50",
        listening && "bg-red-500/12 text-red-600 hover:bg-red-500/20 hover:text-red-600 dark:text-red-400")}>
      <Mic className={cn("h-4 w-4", listening && "animate-pulse motion-reduce:animate-none")} aria-hidden />
    </button>
  );
}
