"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { PageLoading } from "@/components/ui/page-loading";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { authFetch } from "@/lib/auth/client";
import { flowEditorPath, flowListPath } from "@/lib/channels/routes";
import { scopeIncludes } from "@/lib/channels/capabilities";
import { FlowEditorShell } from "./flow-editor-shell";
import type { FlowRow, FlowNodeRow } from "@/lib/flows/types";
import type { FlowChannel } from "@/types";

/**
 * A channel section's flow editor (/whatsapp/flows/[id], /instagram/flows/[id]), and the website chat's
 * (/flows/webchat/[id], left-e).
 *
 * Loads `{flow, nodes}` from `/api/flows/[id]` and hands it to the editor.
 * A flow of the other channel opened here moves to its own section; a legacy
 * 'any' flow opens in either. The API 404s on a flow id the caller cannot
 * see (RLS), which becomes the "Flow not found" state. The section layout
 * (ChannelGate) leaves the setup/attention banner to this full-height page.
 */
export function FlowEditorPage({ channel, flowId }: { channel: FlowChannel; flowId: string }) {
  const router = useRouter();
  const t = useTranslations("Flows.edit");

  const [flow, setFlow] = useState<FlowRow | null>(null);
  const [nodes, setNodes] = useState<FlowNodeRow[]>([]);
  const [draftHash, setDraftHash] = useState<string | null>(null);
  const [sendFailurePath, setSendFailurePath] = useState(false);
  const [oneTimeCodes, setOneTimeCodes] = useState(false);
  const [ticketStep, setTicketStep] = useState(false);
  const [extraSteps, setExtraSteps] = useState(false);
  const [entryLimit, setEntryLimit] = useState(false);
  const [stepOptions, setStepOptions] = useState(false);
  const [refExtras, setRefExtras] = useState(false);
  const [productPicks, setProductPicks] = useState(false);
  const [phoneCanvas, setPhoneCanvas] = useState(false);
  const [backupSms, setBackupSms] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  useEffect(() => {
    if (!flowId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await authFetch(`/api/flows/${encodeURIComponent(flowId)}`);
        if (res.status === 404) {
          if (!cancelled) setNotFound(true);
          return;
        }
        if (!res.ok) throw new Error(`Failed: ${res.status}`);
        const json = (await res.json()) as { flow: FlowRow; nodes: FlowNodeRow[]; draft_hash?: string; send_failure_path?: boolean; extra_steps?: boolean; entry_limit?: boolean; step_options?: boolean; ref_extras?: boolean; product_picks?: boolean; phone_canvas?: boolean; one_time_codes?: boolean; ticket_step?: boolean; backup_sms?: boolean };
        if (cancelled) return;
        if (!scopeIncludes(json.flow.channel_scope, channel)) {
          // Another channel's flow: open it in its own section.
          const own = json.flow.channel_scope;
          router.replace(flowEditorPath(own && own !== "any" ? own : "whatsapp", flowId));
          return;
        }
        setFlow(json.flow);
        setNodes(json.nodes ?? []);
        setDraftHash(json.draft_hash ?? null);
        setSendFailurePath(json.send_failure_path === true);
        setOneTimeCodes(json.one_time_codes === true);
        setTicketStep(json.ticket_step === true);
        setExtraSteps(json.extra_steps === true);
        setEntryLimit(json.entry_limit === true);
        setStepOptions(json.step_options === true);
        setRefExtras(json.ref_extras === true);
        setProductPicks(json.product_picks === true);
        setPhoneCanvas(json.phone_canvas === true);
        setBackupSms(json.backup_sms === true);
      } catch (err) {
        if (!cancelled) {
          console.error(err instanceof Error ? err.name : "flow load failed");
          toast.error(t("loadError"));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [channel, flowId, router, t]);

  if (loading) {
    return <PageLoading />;
  }
  if (notFound || !flow) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <p className="text-sm text-muted-foreground">{t("notFound")}</p>
        <button
          type="button"
          onClick={() => router.push(flowListPath(channel))}
          className="text-sm text-primary hover:opacity-80"
        >
          {t("backToFlows")}
        </button>
      </div>
    );
  }

  return (
    <div data-support-area="automation.flow-builder" className="flow-studio-page flex h-full min-h-0 flex-col">
      {/* The channel's "needs attention" note is a small pill in the editor's header (header.tsx), not a full-width bar. */}
      <div className="min-h-0 flex-1">
        <FlowEditorShell initialFlow={flow} initialNodes={nodes} initialDraftHash={draftHash} section={channel} sendFailurePath={sendFailurePath}
          extraSteps={extraSteps} entryLimit={entryLimit} oneTimeCodes={oneTimeCodes} ticketStep={ticketStep} stepOptions={stepOptions} refExtras={refExtras} productPicks={productPicks} phoneCanvas={phoneCanvas} backupSms={backupSms} />
      </div>
    </div>
  );
}
