"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import {
  ChevronLeft,
  Check,
  History,
  X,
  ChevronDown,
  ChevronRight,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { useWorkspaceTime } from "@/hooks/use-workspace-time"

import { createClient } from "@/lib/data/client"
import type {
  Automation,
  AutomationLog,
  AutomationLogStepResult,
} from "@/types"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/empty-state"
import { InlineError } from "@/components/ui/inline-error"
import { PageHeader } from "@/components/ui/page-header"
import { PageLoading } from "@/components/ui/page-loading"
import { cn } from "@/lib/utils"
import { readableCode } from "@/lib/readable-code"
import { formatRelative } from "@/lib/automations/trigger-meta"
import { channelPath } from "@/lib/channels/routes"
import type { Channel } from "@/types"

/** A row's channel; a row read without the column is WhatsApp. */
const channelOf = (row: { channel?: unknown } | null | undefined): Channel =>
  row?.channel === "instagram" ? "instagram" : "whatsapp"

/** The newest 100 runs, or the newest 100 failed ones. */
export function runLogQuery(db: ReturnType<typeof createClient>, id: string, onlyFailed: boolean) {
  const runs = db
    .from("automation_logs")
    .select("*, contact:contacts(id, name, phone)")
    .eq("automation_id", id)
  return (onlyFailed ? runs.eq("status", "failed") : runs)
    .order("created_at", { ascending: false })
    .limit(100)
}

type Translate = ReturnType<typeof useTranslations>

/** What the engine stores for a step (lib/automations/engine.ts), and the words shown for it. First match wins. */
const RUN_DETAILS: [RegExp, string][] = [
  [/^window_closed$/, "windowClosed"],
  [/^contact_opted_out$/, "optedOut"],
  [/^template skipped: contact (?:is blocked|opted out)$/, "blockedOrOptedOut"],
  [/^template skipped: weekly marketing limit$/, "weeklyLimit"],
  [/^template skipped: marketing messages are switched off$/, "marketingOff"],
  [/^waiting (\S+) minutes$/, "waitingMinutes"],
  [/^waiting (\S+) hours$/, "waitingHours"],
  [/^waiting (\S+) days$/, "waitingDays"],
  [/^branch=yes$/, "conditionMet"],
  [/^branch=no$/, "conditionNotMet"],
  [/^(interactive |template )?sent via Meta /, "sent"],
  [/^tag \S+ already present$/, "tagAlready"],
  [/^tag \S+ added/, "tagAdded"],
  [/^tag \S+ removed$/, "tagRemoved"],
  [/^tag \S+ not present$/, "tagAbsent"],
  [/^tag \S+ not found$/, "tagNotFound"],
  [/^no flow chosen$/, "noFlow"],
  [/^flow \S+ started$/, "flowStarted"],
  [/^flow \S+ conflict$/, "flowBusy"],
  [/^flow \S+ [a-z_]+$/, "flowNotStarted"],
  [/^assigned to \S+$/, "assigned"],
  [/^agent \S+ .*left to routing$/, "assignSkipped"],
  [/^no agent resolved$/, "noAssignee"],
  [/^field \S+ not writable from automations$/, "fieldLocked"],
  [/^(custom field|\w+) updated$/, "fieldUpdated"],
  [/^deal created$/, "dealCreated"],
  [/^deal skipped: /, "dealExists"],
  [/^deal moved$/, "dealMoved"],
  [/^deal not moved: /, "dealLoop"],
  [/^deal already in this stage$/, "dealUnchanged"],
  [/^no open deal in this pipeline$/, "noDeal"],
  [/^webhook (\d+)$/, "webhookAnswered"],
  [/^no conversation to notify about$/, "noChatToNotify"],
  [/^team notified \((\d+)\)$/, "teamNotified"],
  [/^conversation closed$/, "resolved"],
  [/^unknown step: /, "unknownStep"],
  // Errors are stored in the language of the run, so only the raw name in them is matched.
  [/^[a-z]+_tag\b.*\btag_id\b/, "needsContactAndTag"],
  [/^send_template\b.*\btemplate_name\b/, "needsTemplate"],
  [/\btag_added\b/, "noChat"],
  // Any other bare code.
  [/^[a-z]+(_[a-z]+)+$/i, "other"],
]

/** A stored run detail or error in words. Real sentences (Meta's, ours) stay as they are. */
export function runDetail(stored: string, t: Translate, tSteps: Translate): string {
  const text = stored.replace(/; waiting for reply$/, "")
  const type = /^[a-z]+(?:_[a-z]+)+/.exec(text)?.[0]
  const step = type && tSteps.has(type) ? tSteps(type) : null
  const known = RUN_DETAILS.find(([pattern]) => pattern.test(text))
  const part = known?.[0].exec(text)?.[1] ?? ""
  const words = known ? t(`details.${known[1]}`, { amount: part, status: part, count: part, step: step ?? "" })
    : type && step ? step + text.slice(type.length) : text
  return text === stored ? words : `${words} · ${t("details.waitingReply")}`
}

/**
 * One automation's run log in its channel's section. An automation of the
 * other channel is sent to its own section's log. With `failedOnly` (the failure
 * summary's link) it starts on failed runs, with a button to show them all.
 */
export function AutomationLogs({ id, channel, failedOnly = false }: { id: string; channel: Channel; failedOnly?: boolean }) {
  const router = useRouter()
  const t = useTranslations("Automations.logs")
  const tRelative = useTranslations("Automations.relative")
  const tTriggers = useTranslations("Automations.builder.triggers")
  // The trigger in words ("Someone messages for the first time"), not its key.
  const triggerName = (event: string) => (tTriggers.has(`${event}.label`) ? tTriggers(`${event}.label`) : readableCode(event))
  const tSteps = useTranslations("Automations.builder.steps")
  const { timeZone } = useWorkspaceTime()

  const [automation, setAutomation] = useState<Automation | null>(null)
  const [logs, setLogs] = useState<AutomationLog[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [openLogId, setOpenLogId] = useState<string | null>(null)
  const [retryToken, setRetryToken] = useState(0)
  const [onlyFailed, setOnlyFailed] = useState(failedOnly)

  useEffect(() => {
    let stale = false
    async function load() {
      setError(null)
      try {
        const db = createClient()
        const [autRes, logRes] = await Promise.all([
          db
            .from("automations")
            .select("*")
            .eq("id", id)
            .maybeSingle(),
          runLogQuery(db, id, onlyFailed),
        ])
        // The filter changed while this was loading.
        if (stale) return
        if (autRes.error) throw autRes.error
        if (logRes.error) throw logRes.error
        const row = autRes.data as Automation | null
        if (row && channelOf(row) !== channel) {
          router.replace(channelPath(channelOf(row), "automationLogs", id))
          return
        }
        setAutomation(row)
        setLogs((logRes.data ?? []) as AutomationLog[])
      } catch (err) {
        if (stale) return
        setError(err instanceof Error ? err.message : t("loadError"))
      }
    }
    load()
    return () => { stale = true }
  }, [id, channel, retryToken, onlyFailed])

  if (error) {
    return <InlineError message={t("loadError")} onRetry={() => setRetryToken((n) => n + 1)} />
  }

  if (!automation || logs === null) {
    return <PageLoading />
  }

  return (
    <div data-support-area="automation.rule-logs" className="space-y-6">
      <div>
        <button
          type="button"
          onClick={() => router.push(channelPath(channel, "automations"))}
          className="mb-2 -ml-1 flex max-lg:hidden size-8 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground"
          aria-label={t("backAria")}
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <PageHeader className="mb-0" title={automation.name} subtitle={t("title")} />
        {failedOnly && (
          <Button variant="outline" size="sm" className="mt-3" onClick={() => setOnlyFailed((on) => !on)}>
            {t(onlyFailed ? "showAll" : "failedOnly")}
          </Button>
        )}
      </div>

      {logs.length === 0 ? (
        <EmptyState icon={History} title={t(onlyFailed ? "emptyFailed" : "emptyTitle")} body={onlyFailed ? undefined : t("emptyDesc")} />
      ) : (
        // Soft rows, as the Inbox lists them: an initial, the person, what started it, then when.
        <ul data-support-area="automation.rule-logs.list" className="-mx-2 space-y-px">
          {logs.map((log) => {
            const isOpen = openLogId === log.id
            return (
              <li
                key={log.id}
                className={cn("rounded-xl transition-colors duration-150", isOpen ? "bg-muted/50" : "hover:bg-muted/60")}
              >
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setOpenLogId(isOpen ? null : log.id)}
                  className="flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
                >
                  <span className="bg-primary/10 text-primary inline-flex size-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold" aria-hidden>
                    {(log.contact?.name ?? log.contact?.phone ?? "?").trim().charAt(0).toUpperCase()}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">
                      {log.contact?.name ?? log.contact?.phone ?? t("unknownContact")}
                    </div>
                    <div className="truncate text-[13px] text-muted-foreground">
                      {triggerName(log.trigger_event)} · {(log.steps_executed?.length ?? 0) === 1 ? t("step", { count: 1 }) : t("stepPlural", { count: log.steps_executed?.length ?? 0 })}
                    </div>
                  </div>
                  <StatusBadge status={log.status} t={t} />
                  <div className="hidden w-16 shrink-0 text-right text-xs text-muted-foreground sm:block">
                    {formatRelative(log.created_at, tRelative, timeZone)}
                  </div>
                  {isOpen ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  )}
                </button>
                {isOpen && (
                  <div className="px-2 pt-0.5 pb-3 pl-14">
                    <p className="mb-2 text-xs text-muted-foreground sm:hidden">{formatRelative(log.created_at, tRelative, timeZone)}</p>
                    {log.error_message && (
                      <p className="mb-3 rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                        {runDetail(log.error_message, t, tSteps)}
                      </p>
                    )}
                    <ul className="space-y-1.5">
                      {(log.steps_executed ?? []).map((r, i) => (
                        <StepRow key={i} result={r} />
                      ))}
                      {(log.steps_executed ?? []).length === 0 && (
                        <li className="text-xs text-muted-foreground">{t("noSteps")}</li>
                      )}
                    </ul>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

function StatusBadge({ status, t }: { status: AutomationLog["status"], t: ReturnType<typeof useTranslations> }) {
  const classes =
    status === "success"
      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
      : status === "partial"
      ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
      : "bg-red-500/15 text-red-700 dark:text-red-300"
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold",
        classes,
      )}
    >
      {t(`status.${status}`)}
    </span>
  )
}

function StepRow({ result }: { result: AutomationLogStepResult }) {
  const t = useTranslations("Automations.logs")
  const tSteps = useTranslations("Automations.builder.steps")
  const ok = result.status === "success"
  return (
    <li className="flex items-start gap-2 text-xs">
      <span
        className={cn(
          "mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full",
          ok ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" : "bg-red-500/15 text-red-700 dark:text-red-300",
        )}
        aria-hidden
      >
        {ok ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
      </span>
      <span className="shrink-0 text-foreground">{tSteps.has(result.step_type) ? tSteps(result.step_type) : readableCode(result.step_type)}</span>
      {result.detail && (
        <span className="truncate text-muted-foreground">{runDetail(result.detail, t, tSteps)}</span>
      )}
    </li>
  )
}
