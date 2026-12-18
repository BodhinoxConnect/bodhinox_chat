"use client";

import { EyeOff } from "lucide-react";
import { useTranslations } from "next-intl";
import { useFormatter } from "@/lib/format/use-formatter";

interface HiddenMessageRowProps {
  /** The member who hid it, or the "former member" label. */
  hiddenByName: string;
  hiddenAt: string;
  /** True while the message is shown under this row (only on this screen). */
  revealed: boolean;
  onToggle: () => void;
  /** Admins and owners while HIDE_MESSAGE_ENABLED is on: show it to the team again. */
  onUnhide?: () => void;
}

/**
 * v2.4-j: the collapsed placeholder of a message hidden from the team. Only owners and admins ever receive such a
 * row; Show reveals it on this screen alone, Unhide gives it back to the team.
 */
export function HiddenMessageRow({ hiddenByName, hiddenAt, revealed, onToggle, onUnhide }: HiddenMessageRowProps) {
  const t = useTranslations("Inbox.hiddenMessage");
  const formatter = useFormatter();
  const button = "rounded-full px-1.5 font-medium text-foreground/80 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50";
  return (
    <div data-hidden-message className="my-1 flex justify-center">
      <span className="inline-flex max-w-[90%] items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-[11px] text-muted-foreground">
        <EyeOff className="size-3 shrink-0" aria-hidden />
        <span className="truncate">
          {t("hiddenBy", { name: hiddenByName })} · {formatter.dateTime(new Date(hiddenAt), { dateStyle: "medium", timeStyle: "short" })}
        </span>
        <button type="button" onClick={onToggle} className={button} aria-expanded={revealed}>
          {revealed ? t("collapse") : t("show")}
        </button>
        {onUnhide && (
          <button type="button" onClick={onUnhide} className={button}>
            {t("unhide")}
          </button>
        )}
      </span>
    </div>
  );
}
