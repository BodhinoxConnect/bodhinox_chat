"use client";

// P4 UI preview (System B): inbox gap features shown with sample behaviour, no backend yet.
// - Saved replies fill in the customer's details ({{name}}, {{first_name}}, {{phone}}). Real, client side.
// - Polish with AI: rewrites the draft. P4 UI preview: a local sample rewrite; System A wires
//   POST /api/ai/assist/polish (same gate and credits as Draft with AI).
// - Two people in one chat: a banner naming the teammate also in the chat. P4 UI preview: a sample
//   teammate on some chats; System A replaces it with live presence.

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { Eye, Wand2 } from "lucide-react";
import {
  DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { PanelIcon } from "../panel-icon";

/** The details a saved reply may use, in the order the editor offers them. */
export const REPLY_DETAILS = ["first_name", "name", "phone"] as const;
export type ReplyDetail = (typeof REPLY_DETAILS)[number];

/** Fills {{first_name}}, {{name}} and {{phone}}; an unknown or empty detail becomes "there" / blank. */
export function fillReplyDetails(text: string, contact: { name?: string | null; phone?: string | null } | null): string {
  const name = contact?.name?.trim() ?? "";
  const values: Record<ReplyDetail, string> = {
    name: name || "there",
    first_name: name.split(/\s+/)[0] || "there",
    phone: contact?.phone?.trim() ?? "",
  };
  return text.replace(/\{\{\s*(first_name|name|phone)\s*\}\}/gi, (_, key: string) => values[key.toLowerCase() as ReplyDetail]);
}

/** Chips under the saved-reply text box; a tap adds the detail at the end of the text. */
export function ReplyDetailChips({ onInsert }: { onInsert: (token: string) => void }) {
  const t = useTranslations("P4Preview.inbox");
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-muted-foreground">{t("detailsLabel")}</span>
      {REPLY_DETAILS.map((key) => (
        <button
          key={key}
          type="button"
          onClick={() => onInsert(`{{${key}}}`)}
          className="rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t(`detail.${key}`)}
        </button>
      ))}
    </div>
  );
}

const POLISH_STYLES = ["fix", "friendly", "short", "formal"] as const;
type PolishStyle = (typeof POLISH_STYLES)[number];

/** P4 UI preview: a stand-in rewrite so the flow can be tried. The real one comes from the AI. */
function samplePolish(draft: string, style: PolishStyle): string {
  let text = draft.trim().replace(/\s+/g, " ");
  text = text.charAt(0).toUpperCase() + text.slice(1);
  text = text.replace(/\bi\b/g, "I").replace(/\bu\b/gi, "you").replace(/\bpls\b/gi, "please").replace(/\bthx\b/gi, "thanks");
  if (!/[.!?]$/.test(text)) text += ".";
  if (style === "friendly") return `Hi! ${text} Happy to help 😊`;
  if (style === "short") return text.split(/(?<=[.!?])\s/)[0];
  if (style === "formal") return `Dear customer, ${text.charAt(0).toLowerCase()}${text.slice(1)} Kind regards.`;
  return text;
}

/** Compose menu: Polish with AI > Fix spelling / Friendlier / Shorter / More formal. */
export function PolishMenu({ draft, disabled, onDraft }: { draft: string; disabled?: boolean; onDraft: (text: string) => void }) {
  const t = useTranslations("P4Preview.inbox");
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <PanelIcon icon={Wand2} tone="violet" className="size-6 rounded-md" />
        {t("polish")}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="border-border bg-popover">
        {POLISH_STYLES.map((style) => (
          <DropdownMenuItem key={style} disabled={!draft.trim()} onClick={() => onDraft(samplePolish(draft, style))}>
            {t(`polishStyle.${style}`)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

// P4 UI preview: sample teammates. System A replaces this with live presence for the chat.
const SAMPLE_TEAMMATES = ["Priya Sharma", "Arjun Mehta", "Neha Kapoor"];

/** "Priya is also in this chat" above the reply box, so two people do not both answer. */
export function SameChatWarning({ conversationId }: { conversationId: string }) {
  const t = useTranslations("P4Preview.inbox");
  const teammate = useMemo(() => {
    let h = 0;
    for (const c of conversationId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h % 3 === 0 ? SAMPLE_TEAMMATES[h % SAMPLE_TEAMMATES.length] : null;
  }, [conversationId]);
  if (!teammate) return null;
  return (
    <div role="status" className="mb-2 flex items-center gap-2 rounded-xl bg-amber-500/10 px-3.5 py-2.5 text-[13px] text-amber-800 dark:text-amber-300">
      <Eye className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0">{t("sameChat", { name: teammate })}</span>
    </div>
  );
}
