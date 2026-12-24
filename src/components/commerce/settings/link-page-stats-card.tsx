"use client";

/**
 * Commerce → Settings → Marketing → Link page clicks (v2.4-e2, LINK_PAGE_V2_ENABLED; hidden while the API answers 404).
 * Clicks of the last 7, 30 or 90 UTC days, per link, product, post and the Visit shop button, and per day. Counts only.
 */
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { authFetch } from "@/lib/auth/client";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { LinkPageStats } from "@/lib/commerce/link-page-analytics";
import { LoadFailedCard, loadFailed } from "./card-load";

const RANGES = [7, 30, 90] as const;

export function LinkPageStatsCard() {
  const t = useTranslations("Commerce.settings.marketing.linkPageStats");
  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const [stats, setStats] = useState<LinkPageStats | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    loadStats(days).then((res) => {
      if (!live) return;
      setFailed(loadFailed(res));
      if (res?.stats) setStats(res.stats);
    });
    return () => { live = false; };
  }, [days, attempt]);
  if (failed) return <LoadFailedCard title={t("title")} onRetry={() => setAttempt((n) => n + 1)} />;
  if (!stats) return null;

  const labelOf = (row: LinkPageStats["targets"][number]) => row.kind === "shop" ? t("shopLabel")
    : row.kind === "post" ? t("postLabel") : row.label ?? t("removed");

  return (
    <Card id="link-page-stats">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t("range")}>
          {RANGES.map((r) => (
            <button key={r} type="button" aria-pressed={days === r} onClick={() => setDays(r)}
              className={`rounded-full border px-3 py-1 text-xs ${days === r ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground"}`}>
              {t("rangeDays", { days: r })}
            </button>
          ))}
        </div>
        <p className="text-sm">{t("totalClicks", { count: stats.total })}</p>
        {stats.total === 0 ? <p className="text-xs text-muted-foreground">{t("empty")}</p> : (
          <div className="grid gap-4 lg:grid-cols-2">
            <Table>
              <TableHeader><TableRow><TableHead>{t("byTarget")}</TableHead><TableHead className="text-right">{t("clicks")}</TableHead></TableRow></TableHeader>
              <TableBody>
                {stats.targets.map((row) => (
                  <TableRow key={row.key}><TableCell>{labelOf(row)}</TableCell><TableCell className="text-right tabular-nums">{row.clicks}</TableCell></TableRow>
                ))}
              </TableBody>
            </Table>
            <Table>
              <TableHeader><TableRow><TableHead>{t("byDay")}</TableHead><TableHead className="text-right">{t("clicks")}</TableHead></TableRow></TableHeader>
              <TableBody>
                {[...stats.days].reverse().map((row) => (
                  <TableRow key={row.day}><TableCell className="tabular-nums">{row.day}</TableCell><TableCell className="text-right tabular-nums">{row.clicks}</TableCell></TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

async function loadStats(days: number): Promise<{ ok: boolean; status: number; stats?: LinkPageStats } | null> {
  const res = await authFetch(`/api/commerce/link-page/stats?days=${days}`, { cache: "no-store" }).catch(() => null);
  if (!res?.ok) return res;
  return { ok: true, status: res.status, stats: ((await res.json()) as { stats: LinkPageStats }).stats };
}
