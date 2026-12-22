"use client";

/**
 * Planned publishing ("..." in the top bar): the draft, or a named one, goes live at a set time, and the shop from before can come back at
 * another. The plan keeps its own copy, so work goes on in the draft. The rules are in shop-publish-plans.ts.
 */
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { CalendarClock, Loader2 } from "lucide-react";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { fromZonedInput, toZonedInput } from "@/lib/time/workspace-time";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { DatePicker } from "@/components/ui/date-picker";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import type { DraftsView } from "@/lib/commerce/shop-drafts";
import type { PublishPlan } from "@/lib/commerce/shop-publish-plans";
import { useBuilder } from "./builder-context";
import { PanelBody, useStoreList } from "./builder-drafts";
import { PanelHeader } from "./builder-panels";

const MINUTE = 60_000;

export function PlansPanel() {
  const t = useTranslations("Commerce.storeDrafts");
  const te = useTranslations("Commerce.storeEditor");
  const { canEdit, view, dirty, busy: working, settle, reopen, setWorkspace } = useBuilder();
  const { formatDate: format, timeZone, zoneShort } = useWorkspaceTime();
  const confirm = useConfirm();
  const { data, failed, busy, reload, send } = useStoreList<{ plans: PublishPlan[] }>("/api/commerce/store-site/plans");
  const { data: kept } = useStoreList<DraftsView>("/api/commerce/store-site/drafts");
  const [draftId, setDraftId] = useState("");
  const [name, setName] = useState("");
  const [at, setAt] = useState("");
  const [back, setBack] = useState(false);
  const [until, setUntil] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), MINUTE); return () => window.clearInterval(timer); }, []);

  const start = at ? fromZonedInput(at, timeZone) : null, end = back && until ? fromZonedInput(until, timeZone) : null;
  const problem = start && start.getTime() <= now ? t("pastTime")
    : back && start && end && end.getTime() < start.getTime() + 10 * MINUTE ? t("backTooSoon") : null;
  const nothing = !draftId && !view.hasDraft && !dirty;

  const schedule = async () => {
    if (!start || problem || (back && !end)) return;
    const version = await settle();
    if (version === null) return;
    const done = await send({
      action: "schedule", name: name.trim() || (draftId ? "" : t("workingDraft")), draftId: draftId || null, publishAt: start.toISOString(), revertAt: end?.toISOString() ?? null,
      expectedDraftVersion: version, account: view.accountId,
    });
    if (!done) return;
    toast.success(t("planned", { date: format(start) }));
    setName(""); setAt(""); setBack(false); setUntil("");
  };
  const change = async (plan: PublishPlan, action: "cancel" | "end" | "remove") => {
    if (action !== "remove" && !(await confirm({
      title: t(action === "cancel" ? "cancelTitle" : "endTitle", { name: plan.name }), body: t(action === "cancel" ? "cancelBody" : "endBody"),
      confirmLabel: t(action === "cancel" ? "cancelPlan" : "endNow"), destructive: true,
    }))) return;
    // Ending a plan changes the live shop under the open draft, so the draft is saved first and read again after.
    if (action === "end") {
      if ((await settle()) !== null && await send({ action, id: plan.id })) await reopen(t("planEnded"));
      return;
    }
    if (await send({ action, id: plan.id })) toast.success(t(action === "cancel" ? "planCancelled" : "planRemoved"));
  };
  const detail = (p: PublishPlan) => {
    if (p.status === "waiting") return p.revertAt ? t("fromTo", { from: format(p.publishAt), to: format(p.revertAt) }) : t("goesLive", { date: format(p.publishAt) });
    if (p.status === "live") return t("liveUntil", { date: p.revertAt ? format(p.revertAt) : "" });
    if (p.status === "failed") return t(p.problem === "too_late" ? "failedLate" : p.problem === "feature" ? "failedPlan" : "failedDesign");
    return p.problem === "changed" ? t("keptNewer") : format(p.publishAt);
  };

  return (
    <>
      <PanelHeader title={t("plans")} hint={t("plansHint")} onBack={() => setWorkspace("sections")} backLabel={te("backToSections")} />
      <PanelBody ready={!!data} failed={failed} onRetry={reload}>
        {canEdit && (
          <div className="space-y-4 border-b border-border pb-5">
            <div className="space-y-1.5">
              <Label htmlFor="plan-draft">{t("design")}</Label>
              <OptionSelect id="plan-draft" value={draftId} onValueChange={setDraftId} disabled={busy}
                options={[{ value: "", label: t("workingDraft") }, ...(kept?.drafts ?? []).map((d) => ({ value: d.id, label: d.name }))]} />
              <p className="text-xs text-muted-foreground">{t(nothing ? "nothingToPublish" : "ownCopy")}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="plan-name">{t("planName")}</Label>
              <Input id="plan-name" value={name} maxLength={60} disabled={busy} placeholder={t("planNamePlaceholder")} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="plan-at">{t("goLive")} ({zoneShort})</Label>
              <DatePicker id="plan-at" time variant="field" label={t("goLive")} value={at} min={toZonedInput(new Date(now), timeZone)} onChange={setAt} disabled={busy} invalid={!!start && start.getTime() <= now} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="plan-back" className="leading-snug">{t("comeBack")}</Label>
              <Switch id="plan-back" checked={back} disabled={busy} onCheckedChange={setBack} />
            </div>
            {back && (
              <div className="space-y-1.5">
                <Label htmlFor="plan-until">{t("backAt")} ({zoneShort})</Label>
                <DatePicker id="plan-until" time variant="field" label={t("backAt")} value={until} min={at || toZonedInput(new Date(now), timeZone)} onChange={setUntil} disabled={busy} invalid={!!problem && !!end} />
                <p className="text-xs text-muted-foreground">{t("backHint")}</p>
              </div>
            )}
            {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
            <Button type="button" className="w-full" disabled={busy || !!working || nothing || !start || !!problem || (back && !end)} onClick={() => void schedule()}>
              {busy ? <Loader2 className="animate-spin" /> : <CalendarClock />}{t("schedule")}
            </Button>
          </div>
        )}
        {data?.plans.length === 0 ? <EmptyState icon={CalendarClock} title={t("noPlans")} body={t("noPlansBody")} /> : (
          <ul className="divide-y divide-border">
            {data?.plans.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="text-[13px] font-medium [overflow-wrap:anywhere]">{p.name}<span className="ms-1.5 font-normal text-muted-foreground">{t(`status.${p.status}`)}</span></p>
                  <p className="text-xs text-muted-foreground">{detail(p)}</p>
                </div>
                {canEdit && (p.status === "waiting" ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void change(p, "cancel")}>{t("cancelPlan")}</Button>
                  : p.status === "live" ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void change(p, "end")}>{t("endNow")}</Button>
                  : <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void change(p, "remove")}>{t("removePlan")}</Button>)}
              </li>
            ))}
          </ul>
        )}
      </PanelBody>
    </>
  );
}
