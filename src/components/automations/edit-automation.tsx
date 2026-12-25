"use client"
import { authFetch } from "@/lib/auth/client";

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"

import {
  AutomationBuilder,
  fromServerSteps,
  type BuilderInitial,
  type ServerStepNode,
} from "@/components/automations/automation-builder"
import { channelPath } from "@/lib/channels/routes"
import { PageLoading } from "@/components/ui/page-loading"
import type { RuleInsights } from "@/components/automations/rule-phone-preview"
import type { AutomationTriggerType, Channel } from "@/types"
import { Workflow } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CopyToFlowDialog, type CopyToFlowRule } from "@/components/automation/copy-to-flow-dialog"
import { useRulesIntoFlows } from "@/hooks/use-rules-into-flows"
import { useCan } from "@/hooks/use-can"
import { WhyFailingButton } from "@/components/automation/health/why-failing-sheet"

/** A row's channel; a row read without the column is WhatsApp. */
const channelOf = (row: { channel?: unknown } | null | undefined): Channel =>
  row?.channel === "instagram" ? "instagram" : "whatsapp"

/**
 * Edits one automation in its channel's section. An automation of the other
 * channel (a hand-edited URL) is sent to its own section's editor.
 */
export function EditAutomation({ id, channel }: { id: string; channel: Channel }) {
  const router = useRouter()
  const t = useTranslations("Automations.edit")
  const [initial, setInitial] = useState<BuilderInitial | null>(null)
  const [insights, setInsights] = useState<RuleInsights | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  // V1 P3 row 10b: "Copy to a flow" while Rules are moving into Flows (agent and above).
  const rulesIntoFlows = useRulesIntoFlows()
  const canCreate = useCan("send-messages")
  const tCopy = useTranslations("Automations.copyToFlow")
  const [copying, setCopying] = useState<CopyToFlowRule | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      const res = await authFetch(`/api/automations/${id}`)
      if (!res.ok) {
        if (!cancelled) setError(t("loadError", { status: res.status }))
        return
      }
      const body = await res.json()
      if (cancelled) return
      const own = channelOf(body.automation)
      if (own !== channel) {
        router.replace(channelPath(own, "automations", id))
        return
      }
      setInitial({
        id: body.automation.id,
        name: body.automation.name ?? "",
        description: body.automation.description ?? "",
        trigger_type: body.automation.trigger_type as AutomationTriggerType,
        trigger_config: body.automation.trigger_config ?? {},
        is_active: !!body.automation.is_active,
        steps: fromServerSteps((body.steps ?? []) as ServerStepNode[]),
      })
      // The Insights tab beside the preview: what the automation row already counts.
      setInsights({
        id: body.automation.id,
        runs: typeof body.automation.execution_count === "number" ? body.automation.execution_count : 0,
        lastRunAt: typeof body.automation.last_executed_at === "string" ? body.automation.last_executed_at : null,
      })
    }
    load()
    return () => {
      cancelled = true
    }
  }, [id, channel])

  if (error) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3">
        <p className="text-sm text-destructive">{error}</p>
        <button
          onClick={() => router.push(channelPath(channel, "automations"))}
          className="text-sm text-primary hover:text-primary/80"
        >
          {t("back")}
        </button>
      </div>
    )
  }

  if (!initial) {
    return <PageLoading />
  }

  const copyAction = rulesIntoFlows.enabled && canCreate && initial.id ? (
    <>
      <Button variant="outline" size="sm" className="shrink-0" data-testid="rule-editor-copy-to-flow"
        onClick={() => setCopying({ id: initial.id!, name: initial.name, isActive: initial.is_active })}>
        <Workflow className="h-4 w-4" aria-hidden />
        <span className="hidden md:inline">{tCopy("action")}</span>
        <span className="sr-only md:hidden">{tCopy("action")}</span>
      </Button>
      {/* The editor has the rule's own Active switch (and a later Save would write it back), so the
          report here does not offer "Turn off the rule": the switch beside this button does that. */}
      <CopyToFlowDialog rule={copying} canTurnOff={false} onClose={() => setCopying(null)} />
    </>
  ) : null

  return <AutomationBuilder initial={initial} channel={channel} insights={insights}
    headerExtra={<>{initial.id && <WhyFailingButton ruleId={initial.id} />}{copyAction}</>} />
}
