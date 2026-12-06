"use client";

// How members open Khaga Support (khaga-support.tsx): a round Khaga button in the sidebar, just above
// Settings, on every page. The panel opens beside it on desktop (full screen on phones, where the
// drawer closes first). It names itself in a tooltip. A red badge counts unseen replies; a blue one
// counts notes pinned with Annotate and not sent yet.

import { useTranslations } from "next-intl";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { RailTip } from "@/components/ui/rail-tip";
import { cn } from "@/lib/utils";
import { toggleSupport, useSupport } from "./support-store";

export function SupportLauncher({ compact = false, onOpen }: { compact?: boolean; onOpen?: () => void }) {
  const t = useTranslations("KhagaSupport");
  const { open, unread, notes } = useSupport();
  const count = open ? 0 : unread > 0 ? unread : notes;

  return (
    // A span, not a div: the collapsed rail hides direct div children of the sidebar footer.
    <span className={cn("mb-2 flex", compact ? "justify-center" : "px-1.5")}>
      <RailTip label={t("button")}>
        <button
          type="button"
          data-khaga-support=""
          data-testid="khaga-launcher"
          aria-label={unread ? t("openUnread", { count: unread }) : t("open")}
          aria-expanded={open}
          onClick={() => { if (!open) onOpen?.(); toggleSupport(); }}
          className={cn(
            "relative grid size-10 shrink-0 place-items-center rounded-full",
            "bg-[#1d1d1f] shadow-[0_8px_20px_-6px_rgb(0_0_0/0.45),inset_0_0_0_1px_rgb(255_255_255/0.14)] ring-1 ring-black/80",
            "outline-none focus-visible:ring-2 focus-visible:ring-[#0071e3] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--sidebar)]",
            "transition-transform duration-150 ease-out hover:scale-105 active:scale-95 motion-reduce:transform-none",
            open && "ring-2 ring-[#0071e3]",
          )}
        >
          <KhagaIcon character="support" className="size-8" />
          {count > 0 && (
            <span
              data-testid="khaga-unread"
              className={cn(
                "ring-sidebar absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums ring-2",
                unread > 0 ? "bg-red-500 text-white" : "bg-primary text-primary-foreground",
              )}
            >
              {count > 99 ? "99+" : count}
            </span>
          )}
        </button>
      </RailTip>
    </span>
  );
}
