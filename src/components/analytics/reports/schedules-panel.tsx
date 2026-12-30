"use client";

/**
 * Scheduled reports (admins and owners): a report kind and format delivered
 * daily, weekly (Monday) or monthly (the 1st) at a local hour, covering the
 * previous complete day, week or month. Recipients must be admins or owners;
 * each one is rechecked when the report is sent, and the email links to the
 * sign-in download page only. A schedule pauses itself when its creator is no
 * longer an admin. At most 10 schedules per workspace.
 */

import { useCallback, useEffect, useState } from "react";
import { CalendarClock, Loader2, Pause, Play, Trash2 } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";

import { Block } from "@/components/analytics/kit/block";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { PageLoading } from "@/components/ui/page-loading";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { fieldTrigger, stackCell, stackLabel, stackRow, stackTable } from "./reports-tab";
import { authFetch } from "@/lib/auth/client";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { REPORT_FORMATS, requestableKinds, type ReportFormat, type ReportKind, type RunKind } from "@/lib/analytics/report-kinds";
import { callingPublicEnabled } from "@/lib/whatsapp/calling/flag";
import { useAreaAccess } from "@/hooks/use-area";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";

const CADENCES = ["daily", "weekly", "monthly"] as const;
type Cadence = (typeof CADENCES)[number];
const HOURS = Array.from({ length: 24 }, (_, h) => h);

export interface ReportScheduleView {
  id: string;
  kind: RunKind;
  /** Minutes past hourLocal (saved report schedules). */
  minuteLocal?: number;
  /** The saved report a saved_report schedule emails. */
  savedReport?: { id: string; name: string } | null;
  format: ReportFormat;
  cadence: Cadence;
  hourLocal: number;
  recipients: { userId: string; name: string | null }[];
  createdBy: { userId: string; name: string | null };
  pausedAt: string | null;
  pauseReason: "manual" | "creator_lost_access" | "no_recipients" | "plan" | null;
  nextRunAt: string;
}

interface Member {
  user_id: string;
  full_name: string;
  role: string;
}

export function SchedulesPanel() {
  const t = useTranslations("Analytics.reports.schedules");
  const { data: channels } = useWorkspaceChannels();
  const { limited, roleFor } = useAreaAccess();
  const tr = useTranslations("Analytics.reports");
  const tZone = useTranslations("TimeZonePicker");
  const { zoneShort } = useWorkspaceTime();
  const format = useFormatter();
  // Written the way the rest of the page writes a time ("8:00 AM").
  const hourLabel = (h: number, m = 0) => format.dateTime(new Date(Date.UTC(2026, 0, 1, h, m)), { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  const confirm = useConfirm();
  const [loadFailed, setLoadFailed] = useState(false);
  const [formats, setFormats] = useState<readonly ReportFormat[]>(REPORT_FORMATS);
  const [schedules, setSchedules] = useState<ReportScheduleView[] | null>(null);
  const [admins, setAdmins] = useState<Member[]>([]);
  const [kind, setKind] = useState<ReportKind>("campaign_summary");
  const [fileFormat, setFileFormat] = useState<ReportFormat>("csv");
  const [cadence, setCadence] = useState<Cadence>("weekly");
  const [hour, setHour] = useState(8);
  const [recipients, setRecipients] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await authFetch("/api/analytics/reports/schedules", { cache: "no-store" });
      if (!res.ok) throw new Error();
      const body = (await res.json()) as { schedules: ReportScheduleView[]; formats?: ReportFormat[] };
      setSchedules(body.schedules);
      setFormats(body.formats ?? REPORT_FORMATS);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
      setSchedules([]);
    }
  }, []);

  useEffect(() => {
    void load();
    void (async () => {
      try {
        const res = await authFetch("/api/account/members", { cache: "no-store" });
        if (!res.ok) return;
        const members = ((await res.json()) as { members: Member[] }).members;
        setAdmins(members.filter((m) => m.role === "owner" || m.role === "admin"));
      } catch {
        // The picker stays empty; creating then reports the missing recipients.
      }
    })();
  }, [load]);

  const toggle = (id: string) =>
    setRecipients((list) => (list.includes(id) ? list.filter((r) => r !== id) : list.length >= 10 ? list : [...list, id]));

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (recipients.length === 0) {
      setError(t("pickRecipients"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await authFetch("/api/analytics/reports/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, format: fileFormat, cadence, hour_local: hour, recipients }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setError(body?.error || t("saveFailed"));
        return;
      }
      setRecipients([]);
      await load();
    } catch {
      setError(t("saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const patch = async (id: string, change: Record<string, unknown>) => {
    setError(null);
    try {
      const res = await authFetch(`/api/analytics/reports/schedules/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) setError(body?.error || t("saveFailed"));
      await load();
    } catch {
      setError(t("saveFailed"));
    }
  };

  const remove = async (id: string) => {
    if (!(await confirm({ title: t("confirmDelete"), confirmLabel: t("delete"), destructive: true }))) return;
    setError(null);
    try {
      const res = await authFetch(`/api/analytics/reports/schedules/${id}`, { method: "DELETE" });
      if (!res.ok && res.status !== 204) throw new Error();
      await load();
    } catch {
      setError(t("saveFailed"));
    }
  };

  return (
    <Block title={t("title")} sub={t("description")}>
      <div className="space-y-4">
        <form className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_auto_auto_minmax(0,1fr)] lg:gap-x-5" onSubmit={create}>
          <div className="space-y-1.5">
            <Label htmlFor="schedule-kind">{tr("kind")}</Label>
            <Select value={kind} onValueChange={(v) => { if (v) setKind(v as ReportKind); }}>
              <SelectTrigger id="schedule-kind" className={fieldTrigger}>
                <SelectValue>{(v: string) => tr(`kinds.${v as ReportKind}`)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {requestableKinds(callingPublicEnabled(), channels?.tickets === true, !limited || roleFor("chats") === "admin").map((k) => <SelectItem key={k} value={k}>{tr(`kinds.${k}`)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <p className="text-sm leading-none font-medium">{tr("format")}</p>
            <SegmentedControl aria-label={tr("format")} value={fileFormat} onValueChange={setFileFormat}
              options={formats.map((f) => ({ value: f, label: tr(`formats.${f}`) }))} />
          </div>
          <div className="space-y-1.5">
            <p className="text-sm leading-none font-medium">{t("cadence")}</p>
            {/* The three labels are wider than a phone, so there they are a menu. */}
            <div className="sm:hidden">
              <OptionSelect aria-label={t("cadence")} value={cadence} onValueChange={(v) => setCadence(v as typeof cadence)}
                options={CADENCES.map((c) => ({ value: c, label: t(`cadences.${c}`) }))} />
            </div>
            <div className="max-sm:hidden">
              <SegmentedControl aria-label={t("cadence")} value={cadence} onValueChange={setCadence}
                options={CADENCES.map((c) => ({ value: c, label: t(`cadences.${c}`) }))} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="schedule-hour">{t("hour")}</Label>
            <Select value={String(hour)} onValueChange={(v) => { if (v) setHour(Number(v)); }}>
              <SelectTrigger id="schedule-hour" className={fieldTrigger}>
                <SelectValue>{(v: string) => hourLabel(Number(v))}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {HOURS.map((h) => <SelectItem key={h} value={String(h)}>{hourLabel(h)}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">{tZone("inZone", { zone: zoneShort })}</p>
          </div>
          <fieldset className="space-y-1.5 sm:col-span-2 lg:col-span-4">
            <legend className="text-sm font-medium text-foreground">{t("recipients")}</legend>
            {admins.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("noAdmins")}</p>
            ) : (
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {admins.map((m) => (
                  <label key={m.user_id} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground sm:min-h-8">
                    <Checkbox checked={recipients.includes(m.user_id)} onCheckedChange={() => toggle(m.user_id)} />
                    {m.full_name || tr("formerMember")}
                  </label>
                ))}
              </div>
            )}
            <p className="text-xs text-muted-foreground">{t("recipientsHelp")}</p>
          </fieldset>
          <div className="sm:col-span-2 lg:col-span-4">
            <Button type="submit" className="min-h-11 sm:min-h-8" disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t("create")}
            </Button>
          </div>
        </form>
        {error && <p className="text-xs text-destructive" role="alert">{error}</p>}

        {loadFailed ? (
          <InlineError message={t("loadFailed")} onRetry={() => void load()} />
        ) : schedules === null ? (
          <PageLoading rows={2} />
        ) : schedules.length === 0 ? (
          <EmptyState icon={CalendarClock} title={t("empty")} />
        ) : (
          <div className="relative overflow-x-auto rounded-lg border border-border">
            <table role="table" className={stackTable}>
              <thead role="rowgroup" className="max-sm:sr-only">
                <tr role="row" className="bg-muted text-start text-xs text-muted-foreground">
                  <th role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold">{tr("kind")}</th>
                  <th role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold">{t("when")}</th>
                  <th role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold">{t("recipients")}</th>
                  <th role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold">{tr("statusLabel")}</th>
                  <th role="columnheader" scope="col" className="px-3.5 py-2 font-semibold"><span className="sr-only">{t("actions")}</span></th>
                </tr>
              </thead>
              <tbody role="rowgroup" className="max-sm:block">
                {schedules.map((s) => (
                  <tr key={s.id} role="row" className={stackRow}>
                    <td role="cell" className={`${stackCell} text-foreground max-sm:font-medium`}>
                      {s.savedReport ? s.savedReport.name : tr(`kinds.${s.kind}`)}
                      <span className="block text-xs text-muted-foreground">{tr(`formats.${s.format}`)}</span>
                    </td>
                    <td role="cell" className={`${stackCell} text-muted-foreground`}>
                      {t("whenValue", { cadence: t(`cadences.${s.cadence}`), hour: hourLabel(s.hourLocal, s.minuteLocal ?? 0) })}
                    </td>
                    <td role="cell" data-label={t("recipients")} className={`${stackCell} ${stackLabel} text-muted-foreground`}>
                      {s.recipients.map((r) => r.name || tr("formerMember")).join(", ")}
                    </td>
                    <td role="cell" className={`${stackCell} text-muted-foreground`}>
                      {s.pausedAt ? (
                        <span className="inline-flex items-center rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">{t(`paused.${s.pauseReason ?? "manual"}`)}</span>
                      ) : (
                        t("next", { date: format.dateTime(new Date(s.nextRunAt), { dateStyle: "medium", timeStyle: "short" }) })
                      )}
                    </td>
                    <td role="cell" className={`${stackCell} text-end whitespace-nowrap max-sm:text-start`}>
                      <Button type="button" size="icon" variant="ghost" className="size-11 sm:size-8" onClick={() => patch(s.id, { paused: !s.pausedAt })}
                        aria-label={s.pausedAt ? t("resume") : t("pause")}>
                        {s.pausedAt ? <Play className="size-4" /> : <Pause className="size-4" />}
                      </Button>
                      <Button type="button" size="icon" variant="ghost" className="size-11 sm:size-8" onClick={() => remove(s.id)} aria-label={t("delete")}>
                        <Trash2 className="size-4" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Block>
  );
}
