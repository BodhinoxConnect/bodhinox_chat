"use client";

// How members open Khaga Support (khaga-support.tsx), the way most SaaS apps do it:
// - SupportLauncher: a round Khaga button at the bottom right of every page on desktop. The panel opens
//   just above it; while open the button shows a chevron that closes it. It hides while you annotate,
//   so it never covers what you are pointing at.
// - SupportMenuItem: "Support" in the phone menu drawer, where a floating button would cover the chat
//   composer. The drawer closes and the panel opens full screen.
// A red badge counts unseen replies; a blue one counts notes pinned with Annotate and not sent yet.

import { ChevronDown, LifeBuoy } from "lucide-react";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { cn } from "@/lib/utils";
import { toggleSupport, useSupport } from "./support-store";

/** Where the launcher sits: raised above the Inbox composer, hidden in the full-screen flow editor
 *  (its zoom controls are at the bottom right), otherwise in the corner. */
export function launcherSpot(pathname: string): "corner" | "raised" | "hidden" {
  if (/^(?:\/(?:whatsapp|instagram))?\/flows\/[^/]+$/.test(pathname)) return "hidden";
  return pathname === "/inbox" || pathname.startsWith("/inbox/") ? "raised" : "corner";
}

function useBadge() {
  const { open, unread, notes } = useSupport();
  const count = unread > 0 ? unread : notes;
  return { open, unread, count: open ? 0 : count, label: count > 99 ? "99+" : String(count) };
}

export function SupportLauncher() {
  const t = useTranslations("KhagaSupport");
  const { annotating } = useSupport();
  const spot = launcherSpot(usePathname());
  const { open, unread, count, label } = useBadge();
  if (annotating || spot === "hidden") return null;

  return (
    <button
      type="button"
      data-khaga-support=""
      data-testid="khaga-launcher"
      aria-label={open ? t("close") : unread ? t("openUnread", { count: unread }) : t("open")}
      aria-expanded={open}
      title={open ? undefined : t("open")}
      onClick={toggleSupport}
      className={cn(
        "group fixed right-5 z-40 hidden size-14 place-items-center rounded-full lg:grid",
        spot === "raised" ? "bottom-24" : "bottom-5",
        "outline-none focus-visible:ring-4 focus-visible:ring-[#0071e3]/35",
        "transition-[transform,box-shadow,background-color] duration-200 ease-out hover:-translate-y-0.5 active:scale-95 motion-reduce:transform-none",
        open
          ? "bg-[#1d1d1f] text-white shadow-[0_10px_28px_-8px_rgb(0_0_0/0.45)] dark:bg-white dark:text-[#1d1d1f]"
          : "bg-white shadow-[0_10px_30px_-8px_rgb(0_113_227/0.45),0_2px_6px_-1px_rgb(0_0_0/0.12)] ring-1 ring-black/[0.06] hover:shadow-[0_14px_34px_-8px_rgb(0_113_227/0.55),0_2px_6px_-1px_rgb(0_0_0/0.12)] dark:bg-[#2c2c2e] dark:ring-white/10",
      )}
    >
      {/* A soft Bodhinox-blue to sun-orange halo behind Khaga. */}
      {!open && (
        <span aria-hidden className="absolute inset-1 rounded-full bg-[radial-gradient(circle_at_30%_25%,rgb(0_113_227/0.16),transparent_60%),radial-gradient(circle_at_75%_80%,rgb(242_138_36/0.2),transparent_60%)]" />
      )}
      {open ? (
        <ChevronDown aria-hidden className="animate-in spin-in-90 fade-in-0 size-6 duration-200 motion-reduce:animate-none" strokeWidth={2.4} />
      ) : (
        <KhagaIcon character="support" className="animate-in zoom-in-75 fade-in-0 relative size-10 duration-200 motion-reduce:animate-none" />
      )}
      {count > 0 && (
        <span
          data-testid="khaga-unread"
          className={cn(
            "absolute -top-0.5 -right-0.5 flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums ring-2 ring-white dark:ring-[#2c2c2e]",
            unread > 0 ? "bg-red-500 text-white" : "bg-primary text-primary-foreground",
          )}
        >
          {label}
        </span>
      )}
    </button>
  );
}

export function SupportMenuItem({ onOpen }: { onOpen?: () => void }) {
  const t = useTranslations("KhagaSupport");
  const { open, unread, count, label } = useBadge();
  return (
    <button
      type="button"
      data-khaga-support=""
      data-testid="khaga-launcher-menu"
      aria-label={unread ? t("openUnread", { count: unread }) : t("open")}
      aria-expanded={open}
      onClick={() => { if (!open) onOpen?.(); toggleSupport(); }}
      className="studio-sidebar-link text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground mb-0.5 flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-[13px] font-medium transition-colors duration-150 lg:hidden"
    >
      <LifeBuoy className="h-[18px] w-[18px]" />
      <span className="flex-1 text-left">{t("button")}</span>
      {count > 0 && (
        <span className={cn("flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
          unread > 0 ? "bg-red-500 text-white" : "bg-primary text-primary-foreground")}>
          {label}
        </span>
      )}
    </button>
  );
}
