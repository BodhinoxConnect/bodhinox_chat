"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Download, Inbox, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { InlineError } from "@/components/ui/inline-error";
import { SearchField } from "@/components/broadcasts/campaign-ui";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { dayInZone } from "@/lib/time/workspace-time";
import { cn } from "@/lib/utils";
import type { FormDefinition } from "@/lib/whatsapp/forms/types";
import { exportResponses, listResponses, type FormResponseRow, type ResponseRange } from "./form-api";
import { formatAnswer, optionTitles, responseColumns } from "./form-editing";

const PAGE_SIZE = 50;
const ANY_DATE: ResponseRange = { from: "", to: "" };

/** The loaded responses and the dates they were asked for. */
interface Loaded {
  range: ResponseRange;
  rows: FormResponseRow[];
  cursor: string | null;
  excel: boolean;
  failed: boolean;
}

/** Submitted answers, newest first, one column per question. */
export function FormResponses({
  formId,
  definition,
  canExport,
}: {
  formId: string;
  definition: FormDefinition;
  canExport: boolean;
}) {
  const t = useTranslations("Forms.responses");
  const tc = useTranslations("Campaigns");
  const tr = useTranslations("Analytics.range");
  const te = useTranslations("Analytics.insights.saved");
  const td = useTranslations("DatePicker");
  const { timeZone } = useWorkspaceTime();
  const format = useFormatter();
  const [range, setRange] = useState(ANY_DATE);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // The dates whose next page is on its way; other dates chosen meanwhile do not wait for it.
  const [loadingMore, setLoadingMore] = useState<ResponseRange | null>(null);
  const latestRange = useRef(range);
  const [exporting, setExporting] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    let cancelled = false;
    latestRange.current = range;
    listResponses(formId, null, PAGE_SIZE, range)
      .then((page) => ({ range, rows: page.responses, cursor: page.next_cursor, excel: page.excel, failed: false }))
      .catch(() => ({ range, rows: [], cursor: null, excel: false, failed: true }))
      // An answer for dates that were changed meanwhile is dropped.
      .then((next) => !cancelled && setLoaded(next));
    return () => {
      cancelled = true;
    };
  }, [formId, range]);

  // Other dates were chosen: the old rows stay, dimmed, until the new ones are here.
  const reloading = loaded !== null && loaded.range !== range;
  const rows = useMemo(() => loaded?.rows ?? [], [loaded]);
  const cursor = reloading ? null : loaded?.cursor ?? null;
  const filtered = Boolean(range.from || range.to);
  const columns = useMemo(() => responseColumns(definition, rows), [definition, rows]);
  const titles = useMemo(() => optionTitles(definition), [definition]);
  // Search over the loaded responses: contact name or number, or any answer.
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) =>
      (row.contact?.name ?? "").toLowerCase().includes(q) ||
      (row.contact?.phone ?? "").toLowerCase().includes(q) ||
      Object.values(row.answers ?? {}).some((v) => String(v ?? "").toLowerCase().includes(q)));
  }, [rows, query]);

  async function loadMore() {
    setLoadingMore(range);
    try {
      const page = await listResponses(formId, cursor, PAGE_SIZE, range);
      // Only onto the list it continues, never onto one for other dates.
      setLoaded((now) => (now && now === loaded ? { ...now, rows: [...now.rows, ...page.responses], cursor: page.next_cursor } : now));
    } catch {
      if (latestRange.current === range) toast.error(t("loadError"));
    } finally {
      setLoadingMore((now) => (now === range ? null : now));
    }
  }

  async function handleExport(fileFormat: "csv" | "xlsx") {
    setExporting(true);
    try {
      const { ok, reason } = await exportResponses(formId, fileFormat, range);
      if (!ok) toast.error(reason ?? t("exportError"));
    } catch {
      toast.error(t("exportError"));
    } finally {
      setExporting(false);
    }
  }

  if (!loaded) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label={t("loading")} />
      </div>
    );
  }

  // Judged by the dates of the rows on screen, so the text does not change before the new answer is here.
  const noneInDates = Boolean(loaded.range.from || loaded.range.to);
  // The count, dates and search stay for an empty range and while the list reloads, so nothing moves or blinks.
  const tools = rows.length > 0 || filtered || reloading || loaded.failed;
  const exportOff = exporting || reloading || rows.length === 0;
  const exportIcon = exporting ? <Loader2 className="animate-spin" /> : <Download />;

  return (
    <div data-support-area="forms.builder.responses" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {tools && <p aria-live="polite" className="text-sm text-muted-foreground">{rows.length > 0 ? t("summary", { count: rows.length, more: loaded.cursor ? "yes" : "no" }) : "\u00a0"}</p>}
        <div className="flex w-full flex-wrap items-end gap-2 sm:ms-auto sm:w-auto sm:items-center">
          {tools && (
            <div className="flex w-full gap-2 sm:w-auto">
              {(["from", "to"] as const).map((key) => (
                <span key={key} className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground sm:flex-none sm:flex-row sm:items-center sm:gap-2">
                  <span aria-hidden>{tr(key)}</span>
                  <DatePicker
                    label={tr(key)}
                    placeholder={td("anyDate")}
                    value={range[key]}
                    onChange={(day) => setRange({ ...range, [key]: day })}
                    min={key === "to" ? range.from : undefined}
                    max={key === "from" ? range.to : undefined}
                    today={dayInZone(new Date(), timeZone)}
                    className="w-full min-w-0 sm:w-auto sm:min-w-36"
                  />
                </span>
              ))}
            </div>
          )}
          {tools && (
            <SearchField ariaLabel={tc("forms.searchResponses")} placeholder={tc("forms.searchResponses")} value={query} onChange={setQuery} className="sm:w-56" />
          )}
          {canExport && !loaded.excel && (
            <Button variant="outline" size="sm" onClick={() => void handleExport("csv")} disabled={exportOff}>
              {exportIcon}
              {t("export")}
            </Button>
          )}
          {canExport && loaded.excel && (
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="sm" disabled={exportOff} />}>
                {exportIcon}
                {te("export")}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => void handleExport("csv")}>{t("export")}</DropdownMenuItem>
                <DropdownMenuItem onClick={() => void handleExport("xlsx")}>{te("exportXlsx")}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      <div aria-busy={reloading} className={cn("transition-opacity", reloading && "opacity-50")}>
        {loaded.failed ? (
          <InlineError message={t("loadError")} onRetry={() => setRange({ ...range })} className="rounded-xl border border-border bg-card" />
        ) : rows.length === 0 ? (
          <div role="status" className="flex flex-col items-center rounded-xl border border-border bg-card px-6 py-12 text-center">
            <span className="inline-flex size-13 items-center justify-center rounded-2xl bg-primary/10 text-primary" aria-hidden><Inbox className="h-6 w-6" /></span>
            <p className="mt-3 text-[15px] font-semibold text-foreground">{t(noneInDates ? "emptyDates" : "emptyTitle")}</p>
            {noneInDates
              ? <Button variant="outline" size="sm" className="mt-3" onClick={() => setRange(ANY_DATE)}>{tc("clearFilters")}</Button>
              : <p className="mt-1 max-w-sm text-xs text-muted-foreground">{t("emptyDesc")}</p>}
          </div>
        ) : visible.length === 0 ? (
          <p className="rounded-xl border border-border bg-card px-6 py-10 text-center text-sm text-muted-foreground">{tc("forms.noResponseMatches")}</p>
        ) : (
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <Table>
              <TableHeader className="bg-muted">
                <TableRow>
                  <TableHead className="whitespace-nowrap">{t("colDate")}</TableHead>
                  <TableHead>{t("colContact")}</TableHead>
                  {columns.map((c) => (
                    <TableHead key={c.key} className="whitespace-nowrap">{c.label}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="whitespace-nowrap text-muted-foreground">
                      {format.dateTime(new Date(row.created_at), { dateStyle: "medium", timeStyle: "short" })}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {row.contact ? (
                        <span className="flex flex-col">
                          <span className="text-foreground">{row.contact.name || row.contact.phone || t("unnamed")}</span>
                          {row.contact.name && row.contact.phone && (
                            <span className="text-xs text-muted-foreground">{row.contact.phone}</span>
                          )}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">{t("noContact")}</span>
                      )}
                    </TableCell>
                    {columns.map((c) => (
                      <TableCell key={c.key} className="max-w-[18rem] whitespace-normal break-words">
                        {formatAnswer(row.answers[c.key], t("yes"), t("no"), titles.get(c.key))}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      {cursor && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" onClick={loadMore} disabled={loadingMore === range}>
            {loadingMore === range && <Loader2 className="animate-spin" />}
            {t("loadMore")}
          </Button>
        </div>
      )}
    </div>
  );
}
