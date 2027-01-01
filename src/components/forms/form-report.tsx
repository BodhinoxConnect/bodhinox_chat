"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { ClipboardList, UsersRound } from "lucide-react";

import { Panel, reportQuery, useDuration, useReport } from "@/components/analytics/shared";
import { SegmentBuilderDialog } from "@/components/contacts/segment-builder-dialog";
import { Skeleton } from "@/components/dashboard/skeleton";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { FORM_WAIT_HOURS } from "@/lib/audience/outcomes";
import type { AudienceCondition } from "@/lib/audience/filter";
import type { FormReport as Report } from "@/lib/whatsapp/forms/report";

const PERIODS = ["7d", "30d", "90d"] as const;
type Period = (typeof PERIODS)[number];
type Group = "completed" | "not_completed";

/** Backlog 180: how the form did in a period, and the way to message who did or did not complete it. */
export function FormReport({ formId, formName }: { formId: string; formName: string }) {
  const t = useTranslations("Forms.report");
  const tRange = useTranslations("Analytics.range");
  const router = useRouter();
  const [period, setPeriod] = useState<Period>("30d");
  const [group, setGroup] = useState<Group | null>(null);
  const report = useReport<Report & { segments: boolean }>(`/api/whatsapp/forms/${formId}/report`, reportQuery({ preset: period }));
  const data = report.data;
  const conditions = useMemo<AudienceCondition[]>(() => [group === "not_completed"
    ? { field: "form_status", formId, op: "not_completed", waitHours: FORM_WAIT_HOURS[0] }
    : { field: "form_status", formId, op: "completed" }], [group, formId]);

  return (
    <div data-support-area="forms.builder.report" className="space-y-4">
      <SegmentedControl aria-label={tRange("label")} value={period} onValueChange={setPeriod}
        options={PERIODS.map((value) => ({ value, label: tRange(value) }))} />
      {report.loading ? <Skeleton className="h-64 w-full" />
        : report.error || !data ? <InlineError message={t("loadError")} onRetry={report.retry} />
        : <FormReportView report={data} onMessage={setGroup} />}
      <SegmentBuilderDialog
        open={group !== null}
        onOpenChange={(open) => { if (!open) setGroup(null); }}
        segment={null}
        initialConditions={conditions}
        initialName={t(group === "completed" ? "segmentCompleted" : "segmentNotCompleted", { name: formName.slice(0, 60) })}
        onSaved={(segment) => router.push(`/broadcasts/new?segmentId=${encodeURIComponent(segment.id)}`)}
      />
    </div>
  );
}

/** The figures of one answer. */
export function FormReportView({ report: data, onMessage }: { report: Report & { segments: boolean }; onMessage: (group: Group) => void }) {
  const t = useTranslations("Forms.report");
  const format = useFormatter();
  const duration = useDuration();
  const share = (n: number) => format.number(data.sent ? n / data.sent : 0, { style: "percent", maximumFractionDigits: 0 });
  const row = (key: string, label: string, n: number | null) => (
    <li key={key} className="space-y-1.5 py-2.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 break-words text-foreground">{label}</span>
        <span className="shrink-0 tabular-nums">
          {n === null ? <span className="text-muted-foreground">{t("notKnown")}</span> : (
            <><span className="font-semibold text-foreground">{format.number(n)}</span> <span className="text-muted-foreground">{share(n)}</span></>
          )}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className="h-full rounded-full bg-primary" style={{ width: `${data.sent && n ? (n / data.sent) * 100 : 0}%` }} />
      </div>
    </li>
  );

  return (
    <>
      {data.sent === 0 && data.failed === 0 ? (
        <EmptyState icon={ClipboardList} title={t("emptyTitle")} body={t("emptyBody")} className="rounded-xl border border-border bg-card py-12" />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <Panel title={t("stepsTitle")} description={t("stepsHint")}>
            <ul className="divide-y divide-border">
              {row("sent", t("sent"), data.sent)}
              {row("delivered", t("delivered"), data.delivered)}
              {row("read", t("read"), data.read)}
              {row("completed", t("completed"), data.completed)}
            </ul>
            <dl className="mt-3 space-y-2 border-t border-border pt-3 text-sm">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">{t("median")}</dt>
                <dd className="shrink-0 font-semibold tabular-nums">{duration(data.medianSeconds)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">{t("people")}</dt>
                <dd className="shrink-0 font-semibold tabular-nums">{t("peopleValue", { completed: data.peopleCompleted, people: data.people })}</dd>
              </div>
            </dl>
          </Panel>
          <Panel title={t("screensTitle")} description={data.screens ? t("screensHint") : t("screensUnknown")}>
            {data.screens && data.screens.length > 0 && (
              <ul className="divide-y divide-border">
                {data.screens.map((screen, i) => row(`screen-${i}`, `${i + 1}. ${screen.title}`, screen.answered))}
              </ul>
            )}
          </Panel>
        </div>
      )}
      {data.segments && (
        <Panel title={t("messageTitle")} description={t("messageHint")}>
          <div className="flex flex-wrap gap-2">
            {(["not_completed", "completed"] as const).map((value) => (
              <Button key={value} variant="outline" className="h-auto min-h-11 max-w-full whitespace-normal sm:min-h-9" onClick={() => onMessage(value)}>
                <UsersRound aria-hidden />
                {t(value === "completed" ? "messageCompleted" : "messageNotCompleted")}
              </Button>
            ))}
          </div>
        </Panel>
      )}
      <div className="space-y-1 text-xs text-muted-foreground">
        <p>{t("readNote")}</p>
        {data.failed > 0 && <p>{t("failedNote", { count: data.failed })}</p>}
        {data.statusUnknown > 0 && <p>{t("statusNote", { count: data.statusUnknown })}</p>}
        {!!data.unlinked && <p>{t("unlinkedNote", { count: data.unlinked })}</p>}
        {data.limited && <p>{t("limitedNote")}</p>}
      </div>
    </>
  );
}
