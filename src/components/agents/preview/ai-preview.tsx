"use client";

// P4 UI preview (System B): AI agent gap features, local state only. System A adds each switch to
// the agent row and the matching tools to the agent runtime (same AI gate, credits and audit).
// - Fill contact details and move the lead stage from the chat.
// - Sales agent: builds the cart and sends the payment link.
// - Understands voice notes (and VoiceNoteText shows them as text in the inbox).
// - Replies with buttons, product photos and documents.
// - Actions in other systems, and memory of each customer.

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Brain, ChevronRight, FileAudio, Languages, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PreviewPill, ToggleRow } from "@/components/preview/preview-kit";

const SKILLS = ["fillDetails", "salesAgent", "voiceNotes", "richReplies"] as const;
// P4 UI preview: sample actions in the customer's own systems.
const ACTIONS = ["orderStatus", "createTicket", "checkStock", "bookSlot"] as const;

/** One closed row under the agent list; a press opens the switches. */
export function AiSkillsPreview() {
  const t = useTranslations("P4Preview.ai");
  const [on, setOn] = useState<Record<string, boolean>>({ fillDetails: true, salesAgent: false, voiceNotes: true, richReplies: true });
  const [actions, setActions] = useState<Record<string, boolean>>({ orderStatus: true, createTicket: false, checkStock: true, bookSlot: false });
  const [memory, setMemory] = useState(true);
  return (
    <details className="group overflow-hidden rounded-group border border-separator bg-grouped-surface">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 px-3 py-3 outline-none transition-colors duration-150 hover:bg-foreground/[0.03] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset sm:px-4 [&::-webkit-details-marker]:hidden">
        <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-primary-soft text-primary"><Brain className="size-4" /></span>
        <span className="min-w-0 flex-1 leading-snug">
          <span className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">{t("skillsTitle")}<PreviewPill /></span>
          <span className="block text-xs text-muted-foreground">{t("skillsHint")}</span>
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-open:rotate-90 rtl:-scale-x-100" />
      </summary>
      <div className="space-y-4 border-t border-separator p-4">
        <div className="space-y-4">
          {SKILLS.map((key) => (
            <ToggleRow key={key} title={t(`skill.${key}.title`)} hint={t(`skill.${key}.hint`)} checked={on[key]} onChange={(v) => setOn({ ...on, [key]: v })} />
          ))}
        </div>
        <div className="space-y-1 border-t border-separator pt-4">
          <h3 className="text-sm font-semibold">{t("actionsTitle")}</h3>
          <p className="text-xs text-muted-foreground">{t("actionsHint")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {ACTIONS.map((key) => (
            <button key={key} type="button" aria-pressed={actions[key]} onClick={() => setActions({ ...actions, [key]: !actions[key] })}
              className={`rounded-full px-3 py-1.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${actions[key] ? "bg-primary/10 text-primary ring-1 ring-primary/30 hover:bg-primary/15" : "bg-muted text-foreground hover:bg-accent"}`}>
              {t(`action.${key}`)}
            </button>
          ))}
        </div>
        <ToggleRow title={t("memoryTitle")} hint={t("memoryHint")} checked={memory} onChange={setMemory} />
      </div>
    </details>
  );
}

// P4 UI preview: a sample transcript. System A transcribes the audio with the AI provider.
const SAMPLE_TRANSCRIPT = "Hi, I ordered two sarees last week. Can you tell me when they will be delivered? Also, do you have the blue one in cotton?";

/** Under a customer's voice note in the chat: "Show as text". */
export function VoiceNoteText() {
  const t = useTranslations("P4Preview.ai");
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  if (state === "done") {
    return (
      <div className="mt-1.5 max-w-xs space-y-1 rounded-xl bg-muted/70 px-3 py-2 text-[13px] leading-5">
        <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground"><Languages className="size-3" aria-hidden />{t("transcript")}<PreviewPill /></p>
        <p>{SAMPLE_TRANSCRIPT}</p>
      </div>
    );
  }
  return (
    <Button variant="ghost" size="sm" className="mt-1 h-7 rounded-full px-2 text-xs" disabled={state === "busy"}
      onClick={() => { setState("busy"); setTimeout(() => setState("done"), 600); }}>
      {state === "busy" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <FileAudio className="size-3.5" aria-hidden />}
      {t("showText")}
    </Button>
  );
}
