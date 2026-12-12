"use client";

// P4 UI preview (System B): report gap features with sample numbers. System A replaces the samples
// with SQL over leads, orders and chats (withTenant), and stores targets per member and month.
// - SalesTargetsCard: sales by salesperson against a monthly target (Analytics › Team).
// - ChatReviewCard: the AI's review of all chats for unhappy customers and agent quality.

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Frown, Pencil, Target } from "lucide-react";
import { Input } from "@/components/ui/input";
import { PreviewCard } from "@/components/preview/preview-kit";
import { cn } from "@/lib/utils";

const inr = (n: number) => `₹${n.toLocaleString("en-IN")}`;

// P4 UI preview: sample salespeople this month.
const SAMPLE_SALES = [
  { name: "Priya Sharma", won: 9, value: 412_000, target: 400_000 },
  { name: "Arjun Mehta", won: 6, value: 268_500, target: 350_000 },
  { name: "Neha Kapoor", won: 4, value: 151_200, target: 250_000 },
  { name: "Local Tester", won: 2, value: 64_800, target: 150_000 },
];

export function SalesTargetsCard() {
  const t = useTranslations("P4Preview.reports");
  const [targets, setTargets] = useState(SAMPLE_SALES.map((s) => s.target));
  const [editing, setEditing] = useState(false);
  return (
    <PreviewCard icon={Target} title={t("salesTitle")} hint={t("salesHint")}
      action={<button type="button" onClick={() => setEditing(!editing)} className="inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1.5 text-xs font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
        <Pencil className="size-3.5" aria-hidden />{editing ? t("done") : t("setTargets")}
      </button>}>
      <ul className="space-y-3">
        {SAMPLE_SALES.map((s, i) => {
          const pct = Math.min(100, Math.round((s.value / Math.max(1, targets[i])) * 100));
          return (
            <li key={s.name} className="space-y-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                <span className="font-medium">{s.name}</span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t("wonLine", { count: s.won, value: inr(s.value) })}
                  {!editing && ` · ${t("ofTarget", { target: inr(targets[i]) })}`}
                </span>
              </div>
              {editing ? (
                <Input inputMode="numeric" aria-label={t("targetFor", { name: s.name })} value={targets[i]}
                  onChange={(e) => setTargets(targets.map((v, j) => (j === i ? Number(e.target.value.replace(/\D/g, "")) || 0 : v)))}
                  className="h-9 max-w-48 rounded-xl bg-muted" />
              ) : (
                <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={s.name}>
                  <div className={cn("h-full rounded-full", pct >= 100 ? "bg-green-500" : pct >= 60 ? "bg-primary" : "bg-amber-500")} style={{ width: `${pct}%` }} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </PreviewCard>
  );
}

// P4 UI preview: sample findings from the AI review.
const SAMPLE_FLAGS = [
  { who: "Ojas Chopra", why: "waitedLong", agent: "Arjun Mehta", tone: "red" },
  { who: "Esha Hegde", why: "refundAngry", agent: "Priya Sharma", tone: "red" },
  { who: "Jatin Mehta", why: "noAnswer", agent: "Neha Kapoor", tone: "amber" },
] as const;

export function ChatReviewCard() {
  const t = useTranslations("P4Preview.reports");
  return (
    <PreviewCard icon={Frown} title={t("reviewTitle")} hint={t("reviewHint")}>
      <div className="grid grid-cols-3 gap-2 text-center">
        {(["happy", "neutral", "unhappy"] as const).map((k, i) => (
          <div key={k} className="rounded-xl bg-muted/60 px-2 py-3">
            <p className="text-lg font-semibold tabular-nums">{[71, 21, 8][i]}%</p>
            <p className="text-xs text-muted-foreground">{t(`mood.${k}`)}</p>
          </div>
        ))}
      </div>
      <ul className="divide-y rounded-xl border">
        {SAMPLE_FLAGS.map((f) => (
          <li key={f.who} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-sm">
            <span className={cn("size-2 shrink-0 rounded-full", f.tone === "red" ? "bg-red-500" : "bg-amber-500")} aria-hidden />
            <span className="font-medium">{f.who}</span>
            <span className="min-w-0 flex-1 text-muted-foreground">{t(`why.${f.why}`)}</span>
            <span className="text-xs text-muted-foreground">{f.agent}</span>
          </li>
        ))}
      </ul>
    </PreviewCard>
  );
}
