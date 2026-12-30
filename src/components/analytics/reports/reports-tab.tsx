"use client";

/**
 * Analytics → Reports: request a CSV, PDF or Excel report (campaign day-wise,
 * campaign summary, campaigns per member, agent performance, products,
 * services, daily collections) for a date range, then download it when the
 * worker has built it, share it inside the workspace by role, or schedule it. Admins and owners only
 * (POST/GET /api/analytics/reports; downloads go through the audit-logged
 * /api/analytics/reports/[id]/download). Polls while a report is building.
 * Files hold counts and names only, never message content, and expire after
 * 30 days.
 */

import { Fragment, useCallback, useEffect, useState } from "react";
import { Download, FileText, Loader2, Share2 } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";

import { Block } from "@/components/analytics/kit/block";
import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Label } from "@/components/ui/label";
import { PageLoading } from "@/components/ui/page-loading";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { authFetch } from "@/lib/auth/client";
import { REPORT_FORMATS, REPORT_KINDS, requestableKinds, isShareableKind, type ReportFormat, type RunKind } from "@/lib/analytics/report-kinds";
import { callingPublicEnabled } from "@/lib/whatsapp/calling/flag";
import { useAreaAccess } from "@/hooks/use-area";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { SchedulesPanel } from "./schedules-panel";
import { SharePanel } from "./share-panel";
import { DatePicker } from "@/components/ui/date-picker";

export const REPORT_KIND_OPTIONS = REPORT_KINDS;
type Kind = (typeof REPORT_KIND_OPTIONS)[number];
const PRESETS = ["7d", "30d", "90d", "this_week", "last_week", "this_month", "last_month", "custom"] as const;
type Preset = (typeof PRESETS)[number];
type Status = "queued" | "running" | "ready" | "failed" | "expired";

export interface ReportRunView {
  id: string;
  kind: RunKind;
  /** A saved report run's name. */
  reportName?: string | null;
  format?: ReportFormat;
  scheduled?: boolean;
  status: Status;
  params: { from: string; to: string; timezone: string };
  requestedBy: { userId: string; name: string | null } | null;
  rowCount: number | null;
  truncated: boolean;
  error: string | null;
  createdAt: string;
  expiresAt: string;
}

/** A form field's menu: full width, a 44px row on phones. */
export const fieldTrigger = "min-h-11 w-full sm:min-h-9";
/* The runs and schedules tables: under 640px each row is a small stack, so nothing scrolls sideways.
   The roles are written out on the elements because `display: block` would drop them. */
export const stackTable = "w-full text-sm max-sm:block sm:min-w-[40rem]";
export const stackRow = "border-t border-border align-top transition-colors duration-150 hover:bg-muted/50 max-sm:block max-sm:px-4 max-sm:py-3 max-sm:first:border-t-0";
export const stackCell = "px-3.5 py-2.5 max-sm:block max-sm:px-0 max-sm:py-0.5";
/** A stacked cell that needs its column's name (from data-label). */
export const stackLabel = "max-sm:before:me-1.5 max-sm:before:content-[attr(data-label)]";
const POLL_MS = 5_000;
const statusClass: Record<Status, string> = {
  queued: "bg-muted text-muted-foreground",
  running: "bg-primary/10 text-primary",
  ready: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
  failed: "bg-destructive/10 text-destructive",
  expired: "bg-muted text-muted-foreground",
};

export function ReportsTab({ canManage }: { canManage: boolean }) {
  const t = useTranslations("Analytics.reports");
  const { data: channels } = useWorkspaceChannels();
  const { limited, roleFor } = useAreaAccess();
  const format = useFormatter();
  const [kind, setKind] = useState<Kind>("campaign_summary");
  const [preset, setPreset] = useState<Preset>("30d");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [email, setEmail] = useState(false);
  const [fileFormat, setFileFormat] = useState<ReportFormat>("csv");
  const [sharing, setSharing] = useState<string | null>(null);
  /** The file types on offer, from the server (Excel only while it is on). */
  const [formats, setFormats] = useState<readonly ReportFormat[]>(REPORT_FORMATS);
  const [reports, setReports] = useState<ReportRunView[]>([]);
  const [loading, setLoading] = useState(canManage);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await authFetch("/api/analytics/reports", { cache: "no-store" });
      if (!res.ok) throw new Error();
      const body = (await res.json()) as { reports: ReportRunView[]; formats?: ReportFormat[] };
      setReports(body.reports);
      setFormats(body.formats ?? REPORT_FORMATS);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canManage) void load();
  }, [canManage, load]);

  const building = reports.some((r) => r.status === "queued" || r.status === "running");
  useEffect(() => {
    if (!building) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [building, load]);

  if (!canManage) return <p className="text-sm text-muted-foreground">{t("adminsOnly")}</p>;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (preset === "custom" && (!from || !to)) {
      setError(t("pickDates"));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await authFetch("/api/analytics/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(preset === "custom"
          ? { kind, format: fileFormat, preset, from, to, email } : { kind, format: fileFormat, preset, email }),
      });
      const body = (await res.json().catch(() => null)) as { report?: ReportRunView; error?: string } | null;
      if (!res.ok || !body?.report) {
        setError(body?.error || t("requestFailed"));
        return;
      }
      setReports((list) => [body.report!, ...list]);
    } catch {
      setError(t("requestFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const day = (value: string) => format.dateTime(new Date(`${value}T00:00:00`), { dateStyle: "medium" });

  return (
    <div className="space-y-7" data-support-area="analytics.reports.files">
      <Block title={t("title")} sub={t("description")}>
          <form className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[1.5fr_1fr_1fr_auto_auto]" onSubmit={submit}>
            <div className="space-y-1.5">
              <Label htmlFor="report-kind">{t("kind")}</Label>
              <Select value={kind} onValueChange={(v) => { if (v) setKind(v as Kind); }}>
                <SelectTrigger id="report-kind" className={fieldTrigger}>
                  <SelectValue>{(v: string) => t(`kinds.${v as Kind}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {requestableKinds(callingPublicEnabled(), channels?.tickets === true, !limited || roleFor("chats") === "admin").map((k) => <SelectItem key={k} value={k}>{t(`kinds.${k}`)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="report-range">{t("range")}</Label>
              <Select value={preset} onValueChange={(v) => { if (v) setPreset(v as Preset); }}>
                <SelectTrigger id="report-range" className={fieldTrigger}>
                  <SelectValue>{(v: string) => t(`presets.${v as Preset}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {PRESETS.map((p) => <SelectItem key={p} value={p}>{t(`presets.${p}`)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <p className="text-sm leading-none font-medium">{t("format")}</p>
              <SegmentedControl aria-label={t("format")} value={fileFormat} onValueChange={setFileFormat}
                options={formats.map((f) => ({ value: f, label: t(`formats.${f}`) }))} />
            </div>
            {preset === "custom" && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="report-from">{t("from")}</Label>
                  <DatePicker id="report-from" label={t("from")} value={from} onChange={(v) => setFrom(v)} variant="field" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="report-to">{t("to")}</Label>
                  <DatePicker id="report-to" label={t("to")} value={to} onChange={(v) => setTo(v)} variant="field" />
                </div>
              </>
            )}
            {fileFormat === "pdf" && (
              <p className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-5">{t("pdfNote")}</p>
            )}
            {fileFormat === "xlsx" && (
              <p className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-5">{t("xlsxNote")}</p>
            )}
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground sm:col-span-2 lg:col-span-5">
              <Checkbox checked={email} onCheckedChange={(checked) => setEmail(checked === true)} />
              {t("emailMe")}
            </label>
            <div className="sm:col-span-2 lg:col-span-5">
              <Button type="submit" variant="outline" className="min-h-11 sm:min-h-8" disabled={submitting}>
                {submitting && <Loader2 className="size-4 animate-spin" />}
                {t("request")}
              </Button>
            </div>
          </form>
          {error && <p className="mt-3 text-xs text-destructive" role="alert">{error}</p>}
      </Block>

      <Block title={t("listTitle")} sub={t("listDescription")} flush>
          {loadFailed ? (
            <InlineError message={t("loadFailed")} onRetry={() => void load()} />
          ) : loading ? (
            <div className="p-4"><PageLoading rows={3} /></div>
          ) : reports.length === 0 ? (
            <EmptyState icon={FileText} title={t("empty")} />
          ) : (
            <div className="relative overflow-x-auto">
              <table role="table" className={stackTable}>
                <thead role="rowgroup" className="max-sm:sr-only">
                  <tr role="row" className="bg-muted text-start text-xs text-muted-foreground">
                    <th role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold">{t("kind")}</th>
                    <th role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold">{t("range")}</th>
                    <th role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold">{t("requested")}</th>
                    <th role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold">{t("statusLabel")}</th>
                    <th role="columnheader" scope="col" className="px-3.5 py-2 font-semibold"><span className="sr-only">{t("download")}</span></th>
                  </tr>
                </thead>
                <tbody role="rowgroup" className="max-sm:block">
                  {reports.map((r) => (
                    <Fragment key={r.id}>
                    <tr role="row" className={stackRow}>
                      <td role="cell" className={`${stackCell} text-foreground max-sm:font-medium`}>
                        {r.reportName ?? t(`kinds.${r.kind}`)}
                        <span className="block text-xs text-muted-foreground">
                          {t(`formats.${r.format ?? "csv"}`)}{r.scheduled ? ` · ${t("scheduledRun")}` : ""}
                        </span>
                      </td>
                      <td role="cell" className={`${stackCell} text-muted-foreground sm:whitespace-nowrap`}>
                        {t("rangeValue", { from: day(r.params.from), to: day(r.params.to) })}
                      </td>
                      <td role="cell" data-label={t("requested")} className={`${stackCell} ${stackLabel} text-muted-foreground`}>
                        {format.dateTime(new Date(r.createdAt), { dateStyle: "medium", timeStyle: "short" })}
                        {r.requestedBy && <span className="block text-xs">{r.requestedBy.name || t("formerMember")}</span>}
                      </td>
                      <td role="cell" className={stackCell}>
                        <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${statusClass[r.status]}`}>
                          {t(`status.${r.status}`)}
                        </span>
                        {r.status === "ready" && r.rowCount !== null && (
                          <span className="block text-xs text-muted-foreground">
                            {t("rows", { count: r.rowCount })}{r.truncated ? ` · ${r.kind === "message_log" ? t("truncatedLog") : r.format === "pdf" ? t("truncatedPdf") : r.format === "xlsx" ? t("truncatedXlsx") : t("truncated")}` : ""}
                          </span>
                        )}
                        {r.status === "ready" && (
                          <span className="block text-xs text-muted-foreground">
                            {t("expires", { date: format.dateTime(new Date(r.expiresAt), { dateStyle: "medium" }) })}
                          </span>
                        )}
                      </td>
                      <td role="cell" className={`${stackCell} text-end max-sm:text-start`}>
                        {r.status === "ready" ? (
                          <span className="inline-flex flex-wrap gap-1 max-sm:mt-1.5">
                            <a href={`/api/analytics/reports/${r.id}/download`} download
                              className={buttonVariants({ size: "sm", variant: "outline" })}>
                              <Download className="size-4" />
                              {t("download")}
                            </a>
                            {isShareableKind(r.kind) && (
                              <Button type="button" size="sm" variant="ghost" aria-expanded={sharing === r.id}
                                onClick={() => setSharing((id) => (id === r.id ? null : r.id))}>
                                <Share2 className="size-4" />
                                {t("share.open")}
                              </Button>
                            )}
                          </span>
                        ) : (r.status === "queued" || r.status === "running") ? (
                          <Loader2 className="ms-auto size-4 max-sm:ms-0 animate-spin text-primary" aria-label={t("status.running")} />
                        ) : null}
                      </td>
                    </tr>
                    {sharing === r.id && r.status === "ready" && (
                      <tr role="row" className="border-t border-border max-sm:block">
                        <td role="cell" colSpan={5} className="px-3.5 py-2.5 max-sm:block">
                          <SharePanel reportId={r.id} kind={r.kind} />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Block>

      <SchedulesPanel />
    </div>
  );
}
