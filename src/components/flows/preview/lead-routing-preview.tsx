"use client";

// P4 UI preview (System B): new leads from ads and forms get an owner and an instant follow-up.
// Today new-contact automations start only from incoming messages. Local state only; System A adds
// a "new lead from ad / form" trigger and round-robin assignment to the rules engine.

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Zap } from "lucide-react";
import { PillChoice, PreviewCard, ToggleRow } from "@/components/preview/preview-kit";

export function LeadRoutingCard({ className = "mb-5" }: { className?: string } = {}) {
  const t = useTranslations("P4Preview.automation");
  const [on, setOn] = useState(true);
  const [sources, setSources] = useState<Record<string, boolean>>({ ads: true, forms: true, website: false, indiamart: false });
  const [assign, setAssign] = useState<"roundRobin" | "leastBusy" | "fixed">("roundRobin");
  const [followUp, setFollowUp] = useState<"now" | "5m" | "none">("now");
  return (
    <PreviewCard icon={Zap} title={t("routingTitle")} hint={t("routingHint")} className={className}>
      <ToggleRow title={t("routingToggle")} checked={on} onChange={setOn} />
      {on && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs text-muted-foreground">{t("sources")}</span>
            {Object.keys(sources).map((key) => (
              <button key={key} type="button" aria-pressed={sources[key]} onClick={() => setSources({ ...sources, [key]: !sources[key] })}
                className={`rounded-full px-3 py-1.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${sources[key] ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent"}`}>
                {t(`source.${key}`)}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">{t("assign")}</span>
            <PillChoice label={t("assign")} value={assign} onChange={setAssign}
              options={[{ value: "roundRobin", label: t("roundRobin") }, { value: "leastBusy", label: t("leastBusy") }, { value: "fixed", label: t("fixed") }]} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">{t("followUp")}</span>
            <PillChoice label={t("followUp")} value={followUp} onChange={setFollowUp}
              options={[{ value: "now", label: t("now") }, { value: "5m", label: t("after5m") }, { value: "none", label: t("noMessage") }]} />
          </div>
        </div>
      )}
    </PreviewCard>
  );
}
