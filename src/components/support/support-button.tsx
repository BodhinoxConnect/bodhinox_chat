"use client";

// The Support button at the bottom of the sidebar: opens and closes Khaga Support (khaga-support.tsx),
// the way most SaaS apps keep help one click away without covering the page. A red badge counts
// unseen replies; a blue one counts notes pinned with Annotate and not sent yet. In the collapsed
// icon rail it shows only its icon, with a tooltip. On phones it sits in the drawer, which closes
// when the panel opens.

import { LifeBuoy } from "lucide-react";
import { useTranslations } from "next-intl";
import { RailTip } from "@/components/ui/rail-tip";
import { cn } from "@/lib/utils";
import { toggleSupport, useSupport } from "./support-store";

export function SupportButton({ compact = false, onOpen }: { compact?: boolean; onOpen?: () => void }) {
  const t = useTranslations("KhagaSupport");
  const { open, unread, notes } = useSupport();
  const count = unread > 0 ? unread : notes;
  const badge = !open && count > 0 && (
    <span
      data-testid="khaga-unread"
      className={cn(
        "flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
        unread > 0 ? "bg-red-500 text-white" : "bg-primary text-primary-foreground",
        compact && "ring-sidebar absolute -top-1 -right-1 h-4 min-w-4 px-1 text-[10px] ring-2",
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );

  return (
    <RailTip label={t("button")} enabled={compact}>
      <button
        type="button"
        data-khaga-support=""
        data-testid="khaga-launcher"
        aria-label={unread ? t("openUnread", { count: unread }) : t("open")}
        aria-expanded={open}
        onClick={() => { if (!open) onOpen?.(); toggleSupport(); }}
        className={cn(
          "group relative mb-1.5 flex w-full items-center rounded-xl text-left transition-[background-color,box-shadow,transform] duration-200",
          "focus-visible:ring-ring/50 outline-none focus-visible:ring-2 active:scale-[0.98] motion-reduce:transform-none",
          compact ? "min-h-11 justify-center" : "min-h-12 gap-3 px-2.5 py-2",
          // Bodhinox blue fading into the Khaga sun's warm orange, on a soft card.
          "bg-gradient-to-r from-[#0071e3]/[0.09] via-[#0071e3]/[0.05] to-[#f28a24]/[0.12] ring-1 ring-[#0071e3]/15",
          "hover:from-[#0071e3]/[0.14] hover:to-[#f28a24]/[0.18] hover:shadow-[0_4px_14px_-6px_rgb(0_113_227/0.35)]",
          "dark:from-[#0a84ff]/[0.16] dark:via-[#0a84ff]/[0.08] dark:to-[#f28a24]/[0.16] dark:ring-white/10",
          open && "from-[#0071e3]/[0.16] to-[#f28a24]/[0.2] shadow-[0_4px_14px_-6px_rgb(0_113_227/0.35)]",
        )}
      >
        <span
          aria-hidden
          className="relative grid size-8 shrink-0 place-items-center rounded-[10px] bg-gradient-to-br from-[#0a84ff] to-[#0062cc] text-white shadow-[0_2px_6px_-1px_rgb(0_98_204/0.5)]"
        >
          <LifeBuoy className="size-[17px]" strokeWidth={2.2} />
          {compact && badge}
        </span>
        {!compact && (
          <>
            <span className="min-w-0 flex-1 leading-tight">
              <span className="text-foreground block text-[13px] font-semibold">{t("button")}</span>
              <span className="text-muted-foreground block truncate text-[11px]">{t("buttonHint")}</span>
            </span>
            {badge}
          </>
        )}
      </button>
    </RailTip>
  );
}
