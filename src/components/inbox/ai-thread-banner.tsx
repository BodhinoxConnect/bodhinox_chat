"use client";
import { authFetch } from "@/lib/auth/client";

import { useState, useEffect, useCallback } from "react";
import { Hand, Undo2, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useAuth } from "@/hooks/use-auth";

// ------------------------------------------------------------
// Account AI status is the same for every conversation, so cache it per
// account and reuse it across thread switches instead of hitting
// /api/ai/config every time the agent opens a chat.
//
// Keyed by accountId (a multi-account user switching workspaces must not
// see the previous account's status), and only *successful* fetches are
// cached — a transient failure returns a default without poisoning the
// cache, so it retries on the next thread open rather than hiding the
// banner for the whole session.
// ------------------------------------------------------------
export interface AiAccountStatus {
  /** The WhatsApp inbox switch (ai_configs.auto_reply_enabled). */
  autoReplyOn: boolean;
  /** The Instagram inbox switch (Stage 2, ai_configs.instagram_auto_reply_enabled). */
  instagramAutoReplyOn: boolean;
}
const statusCache = new Map<string, AiAccountStatus>();
const OFF: AiAccountStatus = { autoReplyOn: false, instagramAutoReplyOn: false };

/**
 * AI auto-reply is "live" on a channel only when the assistant is configured,
 * the master switch is on, and that channel's inbox switch is on.
 */
export function aiAccountStatus(config: unknown): AiAccountStatus {
  const j = (config ?? {}) as Record<string, unknown>;
  const live = j.configured === true && j.is_active === true;
  return { autoReplyOn: live && j.auto_reply_enabled === true, instagramAutoReplyOn: live && j.instagram_auto_reply_enabled === true };
}

/** The switch that applies to a conversation (legacy rows without a channel are WhatsApp). */
export function autoReplyOnFor(status: AiAccountStatus, channel: string | null | undefined): boolean {
  return channel === "instagram" ? status.instagramAutoReplyOn : status.autoReplyOn;
}

async function fetchAiAccountStatus(accountId: string): Promise<AiAccountStatus> {
  const cached = statusCache.get(accountId);
  if (cached) return cached;
  try {
    const res = await authFetch("/api/ai/config", { cache: "no-store" });
    if (!res.ok) return OFF; // don't cache a transient failure
    const status = aiAccountStatus(await res.json());
    statusCache.set(accountId, status);
    return status;
  } catch {
    return OFF; // don't cache
  }
}

interface AiThreadBannerProps {
  conversationId: string;
  /** `conversations.ai_autoreply_disabled` — bot paused on this thread. */
  disabled: boolean;
  /** The conversation's channel: each channel has its own auto-reply switch. */
  channel?: string | null;
  /** `conversations.ai_handoff_summary` — note the bot left on handoff. */
  handoffSummary?: string | null;
  /** Current assignee; when a human owns the thread the bot won't run,
   *  so the "AI active" banner is suppressed. */
  assignedAgentId?: string | null;
  /** The acting agent — "Take over" assigns the thread to them. */
  currentUserId?: string | null;
  /** Called after a successful toggle so the parent can patch its local
   *  conversation state (the realtime UPDATE also arrives, but this keeps
   *  the banner instant). */
  onChange?: (patch: {
    ai_autoreply_disabled: boolean;
    bot_paused?: boolean;
    assigned_agent_id?: string | null;
  }) => void;
  /** "chip": a compact AI tool for the composer's toolbar; "banner" (default): a row above it. */
  variant?: "banner" | "chip";
}

/**
 * Inbox banner that surfaces + controls the AI auto-reply bot per
 * conversation:
 *   - bot active here → "AI is replying automatically" + [Take over]
 *   - bot paused here → the handoff note (if any) + [Resume AI]
 * Renders nothing when the account has no auto-reply configured, or when
 * the bot is active but a human already owns the thread (nothing to do).
 */
export function AiThreadBanner({
  conversationId,
  disabled,
  channel,
  handoffSummary,
  assignedAgentId,
  currentUserId,
  onChange,
  variant = "banner",
}: AiThreadBannerProps) {
  const t = useTranslations("Inbox.aiBanner");
  const { accountId } = useAuth();
  const [status, setStatus] = useState<AiAccountStatus | null>(null);
  const autoReplyOn = status ? autoReplyOnFor(status, channel) : false;
  const [busy, setBusy] = useState(false);
  // Optimistic local mirror of the pause flag so the banner flips
  // instantly on click; re-seeds whenever the thread (or its server
  // state via realtime) changes.
  const [paused, setPaused] = useState(disabled);
  useEffect(() => setPaused(disabled), [conversationId, disabled]);

  useEffect(() => {
    if (!accountId) return;
    let alive = true;
    fetchAiAccountStatus(accountId).then((s) => alive && setStatus(s));
    return () => {
      alive = false;
    };
  }, [accountId]);

  const toggle = useCallback(
    async (paused: boolean) => {
      setBusy(true);
      try {
        const res = await authFetch(`/api/ai/autoreply/${conversationId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // "Take over" also assigns the thread to the acting agent.
          body: JSON.stringify({ paused, assign_to_me: paused }),
        });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          toast.error(j?.error ?? t("updateError"));
          return;
        }
        setPaused(paused);
        onChange?.({
          ai_autoreply_disabled: paused,
          bot_paused: paused,
          // Take over assigns to the acting agent; resume releases only
          // the caller's own assignment. The realtime UPDATE reconciles
          // the exact value either way.
          ...(paused
            ? currentUserId
              ? { assigned_agent_id: currentUserId }
              : {}
            : { assigned_agent_id: null }),
        });
        toast.success(paused ? t("tookOver") : t("resumed"));
      } catch {
        toast.error(t("networkError"));
      } finally {
        setBusy(false);
      }
    },
    [conversationId, currentUserId, onChange, t],
  );

  // Account has no auto-reply → nothing to show. (Still loading → nothing.)
  if (!autoReplyOn) return null;

  if (variant === "chip") {
    const state: "on" | "paused" = paused || assignedAgentId ? "paused" : "on";
    const detail = paused ? (handoffSummary || t("pausedDetail")) : assignedAgentId ? t("ownedShort") : t("activeDetail");
    return (
      <AiChip
        state={state}
        label={state === "on" ? t("chipOn") : t("chipPaused")}
        title={state === "on" ? t("menuOn") : t("menuPaused")}
        detail={detail}
        action={state === "on" ? t("takeOver") : t("resume")}
        actionIcon={state === "on" ? Hand : Undo2}
        busy={busy}
        onAction={() => toggle(state === "on")}
      />
    );
  }

  // Paused here (a human took over, or the model handed off).
  if (paused) {
    return (
      <Banner tone="muted">
        {/* One line: the title, then the handoff note cut short (the tooltip has all of it). */}
        <p className="min-w-0 flex-1 truncate" title={handoffSummary ?? undefined}>
          <span className="font-medium text-foreground">{t("pausedTitle")}</span>
          {handoffSummary && <span className="text-muted-foreground"> · {handoffSummary}</span>}
        </p>
        <BannerButton onClick={() => toggle(false)} busy={busy} icon={Undo2}>
          {t("resume")}
        </BannerButton>
      </Banner>
    );
  }

  // Assignment is intentional human ownership. Make the reason visible and
  // offer the existing explicit release action; never unassign automatically.
  if (assignedAgentId) return (
    <Banner tone="muted">
      <p className="min-w-0 flex-1 truncate text-muted-foreground" title={t("humanOwned")}>{t("humanOwned")}</p>
      <BannerButton onClick={() => toggle(false)} busy={busy} icon={Undo2}>
        {t("resume")}
      </BannerButton>
    </Banner>
  );

  // Active on this thread.
  return (
    <Banner tone="primary">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="truncate font-medium text-foreground">
          {t("activeText")}
        </span>
      </div>
      <BannerButton onClick={() => toggle(true)} busy={busy} icon={Hand}>
        {t("takeOver")}
      </BannerButton>
    </Banner>
  );
}

function Banner({
  tone,
  children,
}: {
  tone: "primary" | "muted";
  children: React.ReactNode;
}) {
  return (
    // A soft pill above the composer: the AI mark in a round badge (lit while it
    // replies, greyed with a pause dot while a person has the chat), the text and one action.
    <div className="px-3 pt-2 sm:px-4">
      <div
        data-ai-banner={tone}
        className={cn(
          "flex h-9 items-center gap-2 rounded-full border py-1 pr-1 pl-1 text-xs",
          tone === "primary"
            ? "border-primary/20 bg-gradient-to-r from-primary/10 via-primary/5 to-transparent"
            : "border-border bg-muted/50",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "relative grid size-7 shrink-0 place-items-center rounded-full",
            tone === "primary" ? "bg-primary/15" : "bg-background grayscale",
          )}
        >
          <KhagaIcon className="size-4" />
          <span
            className={cn(
              "border-background absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2",
              tone === "primary" ? "bg-emerald-500" : "bg-muted-foreground/60",
            )}
          />
        </span>
        {children}
      </div>
    </div>
  );
}

/** The composer's AI tool: a gradient-ringed chip with the AI mark and a live dot; its menu explains and acts. */
function AiChip({
  state,
  label,
  title,
  detail,
  action,
  actionIcon: ActionIcon,
  busy,
  onAction,
}: {
  state: "on" | "paused";
  label: string;
  title: string;
  detail: string;
  action: string;
  actionIcon: typeof Hand;
  busy: boolean;
  onAction: () => void;
}) {
  const on = state === "on";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        data-ai-chip={state}
        aria-label={title}
        title={title}
        disabled={busy}
        className={cn(
          "group/ai relative inline-flex h-8 shrink-0 items-center rounded-full p-px transition-transform duration-150 active:scale-95 disabled:opacity-60",
          on
            ? "bg-[linear-gradient(120deg,#7c3aed,#2563eb,#06b6d4)] shadow-[0_2px_10px_-2px_rgb(99_102_241/0.45)]"
            : "bg-border",
        )}
      >
        <span className="bg-card group-hover/ai:bg-muted/60 flex h-full items-center gap-1.5 rounded-full pr-2.5 pl-1 transition-colors">
          <span className={cn("relative grid size-6 place-items-center rounded-full", on ? "bg-primary/10" : "bg-muted grayscale")}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <KhagaIcon className="size-4" />}
            <span
              aria-hidden
              className={cn(
                "border-card absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2",
                on ? "bg-emerald-500" : "bg-muted-foreground/60",
              )}
            >
              {on && <span className="absolute inset-0 animate-ping rounded-full bg-emerald-500/60 motion-reduce:hidden" />}
            </span>
          </span>
          <span
            className={cn(
              "text-xs font-semibold whitespace-nowrap",
              on ? "bg-[linear-gradient(120deg,#7c3aed,#2563eb)] bg-clip-text text-transparent" : "text-muted-foreground",
            )}
          >
            {label}
          </span>
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="border-border bg-popover w-52 p-1">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex items-center gap-2 px-2 py-1.5">
            <KhagaIcon className={cn("size-4 shrink-0", !on && "grayscale")} />
            <span className="min-w-0">
              <span className="text-foreground block truncate text-[13px] leading-tight font-semibold">{title}</span>
              <span className="text-muted-foreground block line-clamp-2 text-[11px] leading-snug font-normal" title={detail}>{detail}</span>
            </span>
          </DropdownMenuLabel>
          <DropdownMenuItem onClick={onAction} disabled={busy} className="min-h-8 gap-2 font-medium">
            <ActionIcon className="size-4" />
            {action}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function BannerButton({
  onClick,
  busy,
  icon: Icon,
  children,
}: {
  onClick: () => void;
  busy: boolean;
  icon: typeof Hand;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      // 28px to look at; the after: box makes the touch target 44px tall.
      className="bg-card text-foreground hover:bg-muted border-border relative inline-flex h-7 flex-shrink-0 items-center gap-1 rounded-full border px-2.5 text-[11px] font-semibold shadow-xs transition-colors after:absolute after:-inset-y-2 after:inset-x-0 after:content-[''] disabled:opacity-60"
    >
      {busy ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <Icon className="h-3 w-3" />
      )}
      {children}
    </button>
  );
}
