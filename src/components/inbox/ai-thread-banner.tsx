"use client";
import { authFetch } from "@/lib/auth/client";

import { useState, useEffect, useCallback, useRef } from "react";
import { FileText, Hand, Languages, Loader2, Undo2 } from "lucide-react";
import { AiSparkles } from "@/components/ui/ai-sparkles";
import { cn } from "@/lib/utils";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useAuth } from "@/hooks/use-auth";
import { accountState, type AiChannelsView } from "@/lib/ai/agent-accounts-view";
import { parseSummary } from "./ai-assist/ai-summary-panel";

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
  /**
   * v1.5-i: the website chat switch (ai_configs.webchat_auto_reply_enabled), null when the server did not send it
   * (WEBCHAT_AI_ENABLED off): a web chat thread then shows what it showed before. The widget's own switch is not shown.
   */
  webchatAutoReplyOn: boolean | null;
  /** v2.3-g: the workspace's Messenger switch; false when the server did not send it (Messenger automation off). */
  messengerAutoReplyOn: boolean;
  /** v2.3-g: the Facebook Pages (messenger_pages.id) an agent answers on: a Page without one has no AI, also while the switch is on. */
  messengerPageIds: string[];
}
const statusCache = new Map<string, AiAccountStatus>();
const OFF: AiAccountStatus = { autoReplyOn: false, instagramAutoReplyOn: false, webchatAutoReplyOn: null, messengerAutoReplyOn: false, messengerPageIds: [] };

/**
 * AI auto-reply is "live" on a channel only when the assistant is configured,
 * the master switch is on, and that channel's inbox switch is on. `view` (GET
 * /api/ai/channels) says which Facebook Pages have an agent.
 */
export function aiAccountStatus(config: unknown, view?: AiChannelsView | null): AiAccountStatus {
  const j = (config ?? {}) as Record<string, unknown>;
  const live = j.configured === true && j.is_active === true;
  return { autoReplyOn: live && j.auto_reply_enabled === true, instagramAutoReplyOn: live && j.instagram_auto_reply_enabled === true,
    messengerAutoReplyOn: live && j.messenger_auto_reply_enabled === true,
    messengerPageIds: view?.accounts.filter((a) => a.channel === "messenger" && accountState(view, a).kind === "on").map((a) => a.id) ?? [],
    webchatAutoReplyOn: 'webchat_auto_reply_enabled' in j ? live && j.webchat_auto_reply_enabled === true : null };
}

/** The switch that applies to a conversation (legacy rows without a channel are WhatsApp); a Messenger chat's Page also needs an agent. */
export function autoReplyOnFor(status: AiAccountStatus, channel: string | null | undefined, messengerPageId?: string | null): boolean {
  if (channel === "messenger") return status.messengerAutoReplyOn && !!messengerPageId && status.messengerPageIds.includes(messengerPageId);
  if (channel === "instagram") return status.instagramAutoReplyOn;
  return channel === "webchat" && status.webchatAutoReplyOn !== null ? status.webchatAutoReplyOn : status.autoReplyOn;
}

async function fetchAiAccountStatus(accountId: string): Promise<AiAccountStatus> {
  const cached = statusCache.get(accountId);
  if (cached) return cached;
  try {
    const res = await authFetch("/api/ai/config", { cache: "no-store" });
    if (!res.ok) return OFF; // don't cache a transient failure
    const config = await res.json();
    const status = aiAccountStatus(config);
    if (status.messengerAutoReplyOn) {
      // Failed: the other channels still show theirs, and the next chat asks again.
      const pages = await authFetch("/api/ai/channels", { cache: "no-store" }).catch(() => null);
      if (!pages?.ok) return status;
      status.messengerPageIds = aiAccountStatus(config, ((await pages.json()) as { view: AiChannelsView }).view).messengerPageIds;
    }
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
  /** `conversations.messenger_page_id`: on Messenger the AI answers per Page. */
  messengerPageId?: string | null;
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
  /** Chip only: the composer's AI helpers Khaga can offer here (absent ones are not shown). */
  tools?: ComposerAiTools;
  /** Chip only: the member may ask for a chat summary. */
  canSummarize?: boolean;
}

/** AI helpers the composer lends to Khaga's menu; each is absent when it can't be used right now. */
export interface ComposerAiTools {
  suggestReply?: () => void;
  translateIncoming?: () => void;
  busy: boolean;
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
  messengerPageId,
  handoffSummary,
  assignedAgentId,
  currentUserId,
  onChange,
  variant = "banner",
  tools,
  canSummarize = false,
}: AiThreadBannerProps) {
  const t = useTranslations("Inbox.aiBanner");
  const { accountId } = useAuth();
  const [status, setStatus] = useState<AiAccountStatus | null>(null);
  const autoReplyOn = status ? autoReplyOnFor(status, channel, messengerPageId) : false;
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
    const mood = khagaMood(paused, assignedAgentId);
    return (
      <KhagaChip
        key={conversationId}
        conversationId={conversationId}
        mood={mood}
        handoffSummary={paused ? handoffSummary ?? null : null}
        busy={busy}
        tools={tools}
        canSummarize={canSummarize}
        onToggle={() => toggle(mood === "on")}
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
          "flex h-9 items-center gap-2 rounded-full border py-1 pe-1 ps-1 text-xs",
          tone === "primary"
            ? "border-primary/20 bg-gradient-to-r rtl:bg-gradient-to-l from-primary/10 via-primary/5 to-transparent"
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
              "border-background absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full border-2",
              tone === "primary" ? "bg-emerald-500" : "bg-muted-foreground/60",
            )}
          />
        </span>
        {children}
      </div>
    </div>
  );
}

export type KhagaMood = "on" | "paused" | "owned";

/**
 * Khaga's state on a thread: paused while `ai_autoreply_disabled` is set (a person took over,
 * the model handed off, or a reply was sent from the Instagram app, which the webhook turns
 * into the same flag), owned while a person is assigned, otherwise replying.
 */
export function khagaMood(paused: boolean, assignedAgentId: string | null | undefined): KhagaMood {
  return paused ? "paused" : assignedAgentId ? "owned" : "on";
}
type SummaryState = { kind: "idle" } | { kind: "loading" } | { kind: "done"; text: string; next: string | null } | { kind: "error" };

/**
 * Khaga, the AI assistant, in the composer toolbar: a named chip with a live
 * status dot. Tapping it opens Khaga's card: who it is, what it is doing in
 * this chat (in its own words), and only the actions that work right now:
 * suggest a reply, catch me up (a staff-only summary, shown in Khaga's
 * bubble and never sent), translate their message, and take over / hand back.
 * Its eyes glance around when opened, blink on hover and think while working.
 */
function KhagaChip({
  conversationId,
  mood,
  handoffSummary,
  busy,
  tools,
  canSummarize,
  onToggle,
}: {
  conversationId: string;
  mood: KhagaMood;
  handoffSummary: string | null;
  busy: boolean;
  tools?: ComposerAiTools;
  canSummarize: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations("Inbox.khaga");
  const on = mood === "on";
  const [hover, setHover] = useState(false);
  const [glance, setGlance] = useState(false);
  const [summary, setSummary] = useState<SummaryState>({ kind: "idle" });
  const [open, setOpen] = useState(false);
  // Ctrl+J (Cmd+J on a Mac) calls Khaga from anywhere in the chat.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "j") {
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const glanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (glanceTimer.current) clearTimeout(glanceTimer.current);
  }, []);

  const working = busy || !!tools?.busy || summary.kind === "loading";
  const activity = working ? "thinking" : glance ? "searching" : hover ? "typing" : "idle";
  const status = t(on ? "statusOn" : mood === "paused" ? "statusPaused" : "statusOwned");
  const line = handoffSummary ? t("lineHandoff", { summary: handoffSummary }) : t(on ? "lineOn" : mood === "paused" ? "linePaused" : "lineOwned");

  const catchUp = async () => {
    setSummary({ kind: "loading" });
    try {
      const res = await authFetch("/api/ai/assist/summary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId }),
      });
      const view = parseSummary(await res.json().catch(() => null));
      setSummary(view ? { kind: "done", text: view.summary, next: view.nextSteps[0] ?? null } : { kind: "error" });
    } catch {
      setSummary({ kind: "error" });
    }
  };

  const bubble =
    summary.kind === "loading" ? t("reading")
    : summary.kind === "error" ? t("summaryFailed")
    : summary.kind === "done" ? summary.text
    : line;
  const helpers = [
    tools?.suggestReply && { key: "suggest", icon: AiSparkles, label: t("suggest"), run: tools.suggestReply, keepOpen: false },
    canSummarize && { key: "catchUp", icon: FileText, label: t("catchUp"), run: () => void catchUp(), keepOpen: true },
    tools?.translateIncoming && { key: "translate", icon: Languages, label: t("translate"), run: tools.translateIncoming, keepOpen: false },
  ].filter(Boolean) as { key: string; icon: typeof Hand; label: string; run: () => void; keepOpen: boolean }[];

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) return;
        // A quick look around as the card opens, like someone glancing up.
        setGlance(true);
        if (glanceTimer.current) clearTimeout(glanceTimer.current);
        glanceTimer.current = setTimeout(() => setGlance(false), 1400);
      }}
    >
      <DropdownMenuTrigger
        data-ai-chip={on ? "on" : "paused"}
        data-khaga-chip={mood}
        aria-label={`${t("name")}: ${status}`}
        disabled={busy}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
        className={cn(
          "group/ai relative inline-flex h-8 shrink-0 items-center rounded-full p-px transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] hover:-translate-y-px active:scale-90 disabled:opacity-60",
          on
            ? "bg-orange-200 shadow-[0_2px_10px_-4px_rgb(234_88_12/0.45)] dark:bg-orange-500/40"
            : "bg-border",
        )}
      >
        <span className={cn("flex h-full items-center gap-1.5 rounded-full ps-1 pe-1 transition-colors @min-[25rem]:pe-2.5", on ? "bg-orange-50 group-hover/ai:bg-orange-100/80 dark:bg-orange-950/60 dark:group-hover/ai:bg-orange-900/50" : "bg-card group-hover/ai:bg-muted/50")}>
          <span className={cn("relative grid size-6 place-items-center rounded-full", on ? "bg-white shadow-sm dark:bg-orange-500/15" : "bg-muted")}>
            <KhagaIcon activity={activity} className={cn("size-[18px]", !on && "opacity-70 grayscale")} />
            <span
              aria-hidden
              className={cn(
                "border-card absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full border-2",
                on ? "bg-emerald-500" : mood === "paused" ? "bg-amber-400" : "bg-muted-foreground/50",
              )}
            >
              {on && <span className="absolute inset-0 animate-ping rounded-full bg-emerald-500/60 motion-reduce:hidden" />}
            </span>
          </span>
          <span
            className={cn(
              "hidden text-xs font-semibold whitespace-nowrap @min-[25rem]:inline",
              on ? "text-orange-800 dark:text-orange-200" : "text-muted-foreground",
            )}
          >
            {t("name")}
          </span>
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="top"
        sideOffset={8}
        className="border-border bg-popover w-64 p-1.5 data-open:zoom-in-90 data-open:duration-200 data-open:ease-[cubic-bezier(0.34,1.56,0.64,1)]"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="px-1.5 pt-1 pb-2 font-normal">
            <span className="flex items-center gap-2">
              <span className={cn("relative grid size-8 shrink-0 place-items-center rounded-full ring-1", on ? "bg-amber-50 ring-amber-200 dark:bg-amber-500/10 dark:ring-amber-500/30" : "bg-muted ring-border")}>
                <KhagaIcon activity={activity} className={cn("size-6", !on && "opacity-70 grayscale")} />
              </span>
              <span className="min-w-0">
                <span className="text-foreground flex items-center gap-1.5 text-[13px] leading-tight font-semibold">
                  {t("name")}
                  <kbd className="text-muted-foreground bg-muted rounded px-1 font-sans text-[10px] font-medium" title={t("shortcut")}>{typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘J" : "Ctrl J"}</kbd>
                </span>
                <span className="text-muted-foreground flex items-center gap-1 text-[11px] leading-tight">
                  <span aria-hidden className={cn("size-1.5 rounded-full", on ? "bg-emerald-500" : mood === "paused" ? "bg-amber-400" : "bg-muted-foreground/50")} />
                  {status}
                </span>
              </span>
            </span>
            {/* Khaga speaking: its status in its own words, or the summary it just read. */}
            <span
              data-khaga-says
              aria-live="polite"
              className="bg-muted/70 text-foreground mt-2 block max-h-40 overflow-y-auto rounded-2xl rounded-ss-sm px-3 py-2 text-xs leading-snug whitespace-pre-wrap"
            >
              {summary.kind === "loading" && <Loader2 className="text-muted-foreground me-1.5 inline size-3 animate-spin align-[-2px]" />}
              {summary.kind === "done" ? <span className="khaga-reveal block">{bubble}</span> : bubble}
              {summary.kind === "done" && summary.next && (
                <span className="text-muted-foreground mt-1.5 block">{t("nextStep", { step: summary.next })}</span>
              )}
              {summary.kind === "done" && <span className="text-muted-foreground mt-1.5 block text-[10px]">{t("staffOnly")}</span>}
            </span>
          </DropdownMenuLabel>
          {helpers.map(({ key, icon: Icon, label, run, keepOpen }) => (
            <DropdownMenuItem
              key={key}
              data-khaga-action={key}
              closeOnClick={!keepOpen}
              disabled={working}
              onClick={run}
              className="min-h-8 gap-2"
            >
              <Icon className="size-4 text-orange-600 dark:text-orange-400" />
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        {helpers.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem data-khaga-action={on ? "takeOver" : "handBack"} onClick={onToggle} disabled={busy} className="min-h-8 gap-2 font-medium">
          {on ? <Hand className="size-4" /> : <Undo2 className="size-4 rtl:-scale-x-100" />}
          {on ? t("takeOver") : t("handBack")}
        </DropdownMenuItem>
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
        <Icon className={cn("h-3 w-3", Icon === Undo2 && "rtl:-scale-x-100")} />
      )}
      {children}
    </button>
  );
}
