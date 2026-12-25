"use client";

// How members open Khaga Support (khaga-support.tsx): "Support" in the sidebar, just below Settings,
// on every page. It is a sidebar row like the others: a plain life-ring icon (not the Khaga sun mark) and
// the label; in the collapsed rail the icon alone, with a tooltip. Opening it brings Khaga himself, the
// 3D robot, beside the panel for 30 seconds (khaga-support.tsx). The panel opens beside the sidebar on desktop (full
// screen on phones, where the drawer closes first). A red badge counts unseen replies; a blue one
// counts saved page notes not sent yet. Hidden while Khaga Support is off for the workspace.

import { useTranslations } from "next-intl";
import { LifeBuoy } from "lucide-react";
import { RailTip } from "@/components/ui/rail-tip";
import { cn } from "@/lib/utils";
import { toggleSupport, useSupport } from "./support-store";

export function SupportLauncher({ compact = false, onOpen }: { compact?: boolean; onOpen?: () => void }) {
  const t = useTranslations("KhagaSupport");
  const { enabled, open, unread, drafts } = useSupport();
  if (!enabled) return null;
  const count = open ? 0 : unread > 0 ? unread : drafts;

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
          "studio-sidebar-link group flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-start text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 lg:min-h-10",
          "focus-visible:ring-ring/50 outline-none focus-visible:ring-2",
          open
            ? "bg-sidebar-accent text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.06),0_4px_14px_rgb(0_0_0/0.05)] dark:shadow-none"
            : "text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground",
        )}
      >
        <LifeBuoy aria-hidden="true" strokeWidth={1.75} className={cn("size-5 shrink-0", open && "text-primary fill-primary/25")} />
        <span className="flex-1">{t("button")}</span>
        {count > 0 && (
          <span
            data-testid="khaga-unread"
            className={cn(
              "flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[12px] font-semibold tabular-nums",
              unread > 0 ? "bg-red-500 text-white" : "bg-primary text-primary-foreground",
            )}
          >
            {count > 99 ? "99+" : count}
          </span>
        )}
      </button>
    </RailTip>
  );
}
