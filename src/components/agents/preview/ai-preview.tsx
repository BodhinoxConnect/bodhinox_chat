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
import { AudioLines, Boxes, Brain, CalendarCheck, Check, ContactRound, FileAudio, Images, Languages, Loader2, PackageSearch, Plug, ShoppingCart, Ticket, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PreviewPill } from "@/components/preview/preview-kit";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import styles from "./ai-preview.module.css";

const SKILLS = [["fillDetails", ContactRound], ["salesAgent", ShoppingCart], ["voiceNotes", AudioLines], ["richReplies", Images]] as const;
// P4 UI preview: sample actions in the customer's own systems.
const ACTIONS = [["orderStatus", PackageSearch], ["createTicket", Ticket], ["checkStock", Boxes], ["bookSlot", CalendarCheck]] as const;

/** One skill as a tile: its icon sits in a small dark window like the agents' and lights up while it is on. */
function SkillTile({ icon: Icon, title, hint, checked, onChange }: {
  icon: LucideIcon; title: string; hint: string; checked: boolean; onChange: (on: boolean) => void;
}) {
  return (
    <li className="flex min-w-0 flex-col rounded-group border border-separator bg-grouped-surface p-4 @4xl:col-span-2 @4xl:nth-[n+4]:col-span-3">
      <div className="flex items-start justify-between gap-3">
        <SkillIcon icon={Icon} on={checked} />
        <Switch checked={checked} onCheckedChange={onChange} aria-label={title} className="mt-1" />
      </div>
      <h3 className="mt-3.5 text-[17px] leading-snug font-semibold tracking-tight text-balance">{title}</h3>
      <p className="mt-1 text-sm leading-normal text-pretty text-muted-foreground">{hint}</p>
    </li>
  );
}

function SkillIcon({ icon: Icon, on }: { icon: LucideIcon; on: boolean }) {
  return (
    <span aria-hidden className={styles.lamp} data-lit={on || undefined}><Icon strokeWidth={1.75} /></span>
  );
}

/** Everything else the agent can do, all on show: one tile per skill, and the actions in other systems. */
export function AiSkillsPreview() {
  const t = useTranslations("P4Preview.ai");
  const [on, setOn] = useState<Record<string, boolean>>({ fillDetails: true, salesAgent: false, voiceNotes: true, richReplies: true });
  const [actions, setActions] = useState<Record<string, boolean>>({ orderStatus: true, createTicket: false, checkStock: true, bookSlot: false });
  const [memory, setMemory] = useState(true);
  return (
    <section aria-labelledby="ai-skills-title" className="@container min-w-0">
      <div className="mb-3.5 px-1">
        <h2 id="ai-skills-title" className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[22px] leading-tight font-semibold tracking-tight">{t("skillsTitle")}<PreviewPill /></h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("skillsHint")}</p>
      </div>
      <ul className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-6">
        {SKILLS.map(([key, icon]) => (
          <SkillTile key={key} icon={icon} title={t(`skill.${key}.title`)} hint={t(`skill.${key}.hint`)} checked={on[key]} onChange={(v) => setOn({ ...on, [key]: v })} />
        ))}
        <SkillTile icon={Brain} title={t("memoryTitle")} hint={t("memoryHint")} checked={memory} onChange={setMemory} />
        <li className="flex min-w-0 flex-col gap-3.5 rounded-group border border-separator bg-grouped-surface p-4 @4xl:col-span-6 @4xl:flex-row @4xl:items-center">
          <SkillIcon icon={Plug} on={Object.values(actions).some(Boolean)} />
          <div className="min-w-0 flex-1">
            <h3 className="text-[17px] leading-snug font-semibold tracking-tight">{t("actionsTitle")}</h3>
            <p className="mt-1 text-sm leading-normal text-pretty text-muted-foreground">{t("actionsHint")}</p>
          </div>
          <div className="flex flex-wrap gap-2 @4xl:max-w-[55%] @4xl:justify-end">
            {ACTIONS.map(([key, Icon]) => (
              <button key={key} type="button" aria-pressed={actions[key]} onClick={() => setActions({ ...actions, [key]: !actions[key] })}
                className={cn("inline-flex min-h-8 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium outline-none transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11",
                  actions[key] ? "bg-[#F47A12]/12 text-[#9A4300] hover:bg-[#F47A12]/18 dark:text-[#FFB25A]" : "bg-muted text-muted-foreground hover:text-foreground")}>
                {actions[key] ? <Check className="size-3.5" aria-hidden /> : <Icon className="size-3.5" aria-hidden />}
                {t(`action.${key}`)}
              </button>
            ))}
          </div>
        </li>
      </ul>
    </section>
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
