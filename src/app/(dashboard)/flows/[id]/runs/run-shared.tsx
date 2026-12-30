"use client";

// Shared by the run history and run detail pages.
import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { authFetch } from "@/lib/auth/client";
import { type BuilderNode } from "@/components/flows/shared";
import { useStepName } from "@/components/flows/forms/fields";
import { sendFallbackEmailUiEnabled } from "@/lib/fallback/flag";
import { BACKUP_SMS_REASON } from "@/lib/flows/send-failure-port";
import {
  CircleAlert,
  CircleCheck,
  Clock,
  PauseCircle,
  PlayCircle,
  UserPlus,
} from "lucide-react";

import { cn } from "@/lib/utils";

export interface RunRow {
  id: string;
  status:
    | "active"
    | "completed"
    | "handed_off"
    | "timed_out"
    | "paused_by_agent"
    | "cancelled"
    | "failed";
  current_node_key: string | null;
  started_at: string;
  last_advanced_at: string;
  ended_at: string | null;
  end_reason: string | null;
  vars: Record<string, unknown>;
  reprompt_count: number;
  flow_version_id: string | null;
  version: number | null;
  contact: { id: string; name: string | null; phone: string } | null;
}

export const RUN_STATUSES: RunRow["status"][] = ["active", "completed", "handed_off", "timed_out", "paused_by_agent", "cancelled", "failed"];

export function runStatusKey(status: RunRow["status"]): string {
  return status === "active"
    ? "statusActive"
    : status === "completed"
    ? "statusCompleted"
    : status === "handed_off"
    ? "statusHandedOff"
    : status === "timed_out"
    ? "statusTimedOut"
    : status === "paused_by_agent"
    ? "statusPaused"
    : status === "cancelled"
    ? "statusCancelled"
    : "statusFailed";
}

export interface EventRow {
  flow_run_id: string;
  event_type: string;
  node_key: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}

export const STATUS_META: Record<
  RunRow["status"],
  { classes: string; icon: typeof Clock }
> = {
  active: {
    classes: "border-emerald-600/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    icon: PlayCircle,
  },
  completed: {
    classes: "border-border bg-muted text-muted-foreground",
    icon: CircleCheck,
  },
  handed_off: {
    classes: "border-amber-600/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    icon: UserPlus,
  },
  timed_out: {
    classes: "border-border bg-muted/60 text-muted-foreground",
    icon: Clock,
  },
  paused_by_agent: {
    classes: "border-border bg-muted text-muted-foreground",
    icon: PauseCircle,
  },
  failed: {
    classes: "border-red-600/40 bg-red-500/10 text-red-700 dark:text-red-300",
    icon: CircleAlert,
  },
  cancelled: {
    classes: "border-border bg-muted text-muted-foreground",
    icon: PauseCircle,
  },
};

const EVENT_COLOR: Record<string, string> = {
  started: "text-emerald-700 dark:text-emerald-300",
  node_entered: "text-muted-foreground",
  message_sent: "text-sky-700 dark:text-sky-300",
  reply_received: "text-primary",
  fallback_fired: "text-amber-700 dark:text-amber-300",
  handoff: "text-amber-700 dark:text-amber-300",
  timeout: "text-muted-foreground",
  error: "text-red-700 dark:text-red-300",
  completed: "text-emerald-700 dark:text-emerald-300",
  delay_scheduled: "text-sky-700 dark:text-sky-300",
  input_invalid: "text-amber-700 dark:text-amber-300",
  attribute_set: "text-muted-foreground",
  migrated: "text-sky-700 dark:text-sky-300",
  replayed: "text-amber-700 dark:text-amber-300",
  limit_reached: "text-amber-700 dark:text-amber-300",
};

const KNOWN_EVENTS = new Set(Object.keys(EVENT_COLOR));

/** "ask_order" → "Ask order": a step key read aloud, when the step is no longer in the flow. */
export function readKey(key: string): string {
  const s = key.replace(/[_-]+/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : key;
}

/**
 * Step names for a run's events: the flow's steps as people read them ("Ask question · What's your order?"),
 * never the raw step key. The flow is read once; a step since removed reads its key as words.
 */
export function useRunStepNames(flowId: string | undefined): (key: string) => string {
  const [nodes, setNodes] = useState<BuilderNode[]>([]);
  const name = useStepName();
  useEffect(() => {
    if (!flowId) return;
    let cancelled = false;
    authFetch(`/api/flows/${encodeURIComponent(flowId)}`)
      .then((res) => (res.ok ? (res.json() as Promise<{ nodes?: BuilderNode[] }>) : null))
      .then((json) => { if (!cancelled && json?.nodes) setNodes(json.nodes); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [flowId]);
  return useCallback((key: string) => {
    const node = nodes.find((n) => n.node_key === key);
    return node ? name(node) : readKey(key);
  }, [nodes, name]);
}

export function EventLine({ ev, stepName = readKey }: { ev: EventRow; stepName?: (key: string) => string }) {
  const t = useTranslations("Flows.logs.events");
  const cls = EVENT_COLOR[ev.event_type] ?? "text-muted-foreground";
  const { formatWith } = useWorkspaceTime();
  const detail = describePayload(ev.payload, t, stepName);
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-lg px-2 py-1.5 text-xs">
      <span className="w-16 shrink-0 text-[11px] text-muted-foreground tabular-nums">
        {formatWith(ev.created_at, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })}
      </span>
      <span className={cn("shrink-0 font-medium", cls)}>
        {KNOWN_EVENTS.has(ev.event_type) ? t(ev.event_type) : t("other")}
      </span>
      {ev.node_key && (
        <span className="min-w-0 max-w-full truncate rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground">
          {stepName(ev.node_key)}
        </span>
      )}
      {detail && <span className="min-w-0 break-words text-[11px] text-muted-foreground">{detail}</span>}
    </div>
  );
}

/** What "Ask to follow" (v3.3-b) says about itself, engine/follow-gate.ts. */
const FOLLOW_REASONS: Record<string, "followRemembered" | "followSentAnyway" | "followTryNotCounted" | undefined> = {
  follow_remembered: "followRemembered",
  follow_gate_sent_anyway: "followSentAnyway",
  follow_try_not_counted: "followTryNotCounted",
};

export function describePayload(payload: Record<string, unknown>, t: ReturnType<typeof useTranslations>, stepName: (key: string) => string): string {
  // The one detail that explains the event; every value is in the run's details.
  const text = (k: string) => (typeof payload[k] === "string" || typeof payload[k] === "number" ? String(payload[k]).slice(0, 80) : "");
  if (text("reply_id")) return t("tapped", { reply: readKey(text("reply_id")) });
  if (text("captured_key")) return t("savedAs", { key: text("captured_key") });
  if (payload.reason === BACKUP_SMS_REASON) return t(sendFallbackEmailUiEnabled() ? "backup" : "backupSms");
  const follow = FOLLOW_REASONS[text("reason")];
  if (follow) return t(follow);
  if (text("reason")) {
    // An error's detail (e.g. Meta's reason for refusing a send) is what explains it.
    const extra = typeof payload.detail === "string" && payload.detail ? ` — ${payload.detail.slice(0, 300)}` : "";
    return t("reason", { reason: readKey(text("reason")) }) + extra;
  }
  if (text("advancing_to")) return t("next", { step: stepName(text("advancing_to")) });
  return "";
}
