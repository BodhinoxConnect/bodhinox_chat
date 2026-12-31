"use client";

// What a saved reply's row says about its files and its audience (A02, 200, 214): shared by the "/" list, the picker and
// Settings. Rendered only while composerTools is on; without it the rows keep their own single text line.

import { Lock, Paperclip } from "lucide-react";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";
import { interactivePayloadPreviewText } from "@/lib/whatsapp/interactive";
import type { QuickReply } from "@/types";

const presentFiles = (qr: QuickReply) => (qr.files ?? []).filter((file) => file.available !== false);

/** The words of the row's second line, also what search reads: the text, or the names of the files when there is none. */
export function quickReplyText(qr: QuickReply): string {
  if (qr.kind === "interactive" && qr.interactive_payload) return interactivePayloadPreviewText(qr.interactive_payload);
  return qr.content_text || qr.media?.filename || presentFiles(qr).map((file) => file.filename).join(", ");
}

/** "Only me" beside the name of a private reply; only its owner ever receives one. */
export function PrivateMark({ qr }: { qr: QuickReply }) {
  const t = useTranslations("SettingsRedesign.quickReplies");
  if (!qr.owner_user_id) return null;
  return (
    <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1 text-xs font-normal">
      <Lock className="size-3" aria-hidden />
      {t("audienceMe")}
    </span>
  );
}

/** Second line: the text with the number of files, or the files' names; nothing when there is neither. */
export function QuickReplyLine({ qr, className }: { qr: QuickReply; className?: string }) {
  const t = useTranslations("SettingsRedesign.quickReplies");
  const count = presentFiles(qr).length;
  const text = quickReplyText(qr) || (qr.files?.length ? t("filesGone") : "");
  if (!text) return null;
  return (
    <span className={cn("text-muted-foreground flex min-w-0 items-center gap-1.5", className)}>
      {count > 0 && !qr.content_text && <Paperclip className="size-3 shrink-0" aria-hidden />}
      <span dir="auto" className="min-w-0 truncate">{text}</span>
      {count > 0 && !!qr.content_text && (
        <span className="inline-flex shrink-0 items-center gap-0.5">
          <Paperclip className="size-3" aria-hidden />
          <span aria-hidden>{count}</span>
          <span className="sr-only">{t("fileCount", { count })}</span>
        </span>
      )}
    </span>
  );
}
