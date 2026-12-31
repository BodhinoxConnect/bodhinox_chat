"use client";

/**
 * Ask question › Answer: Date. Quick choices, a calendar and which days are allowed,
 * with the recommended choices marked (docs/v1-ui/DATE_ANSWER_PLAN.md). The options are
 * read and checked by src/lib/flows/date-answer.ts, the same helper the live chat uses.
 */

import { useId } from "react";
import { CalendarDays, Info } from "lucide-react";
import { useTranslations } from "next-intl";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { DATE_MAX_DAYS_LIMIT, readDateAnswer, type DateQuick } from "@/lib/flows/date-answer";

function Recommended() {
  const t = useTranslations("Flows.builder.form.dateAnswer");
  return (
    <span className="rounded-full bg-emerald-500/12 px-1.5 py-px text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
      {t("recommended")}
    </span>
  );
}

export function DateAnswerSettings({ cfg, onUpdateConfig, instagram, messenger = false }: {
  cfg: Record<string, unknown>;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  instagram: boolean;
  messenger?: boolean;
}) {
  const t = useTranslations("Flows.builder.form.dateAnswer");
  const tMessenger = useTranslations("Flows.messenger");
  const id = useId();
  const answer = readDateAnswer(cfg);
  const toggleQuick = (quick: DateQuick, on: boolean) => {
    const next = (["today", "tomorrow"] as DateQuick[]).filter((q) => (q === quick ? on : answer.quick.includes(q)));
    onUpdateConfig({ date_quick: next });
  };
  const row = "flex items-center gap-2 text-[13px] text-foreground";

  return (
    <div className="space-y-3 rounded-xl border border-border/70 p-3" data-date-answer="">
      <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <CalendarDays className="size-3.5 text-primary" aria-hidden />{t("title")}
      </p>

      <fieldset className="space-y-1.5">
        <legend className="mb-1 text-xs text-muted-foreground">{t("quickLabel")}</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {(["today", "tomorrow"] as const).map((quick) => (
            <label key={quick} className={row}>
              <Checkbox checked={answer.quick.includes(quick)} onCheckedChange={(on) => toggleQuick(quick, !!on)} />
              {t(quick)}
            </label>
          ))}
          <Recommended />
        </div>
      </fieldset>

      <div className="space-y-1">
        <label className={row}>
          <Checkbox checked={answer.calendar} onCheckedChange={(on) => onUpdateConfig({ date_calendar: !!on })} />
          {t("calendar")}<Recommended />
        </label>
        <p className="pl-6 text-[11px] text-muted-foreground">{messenger ? tMessenger("calendarHelp") : instagram ? t("calendarInstagram") : t("calendarHelp")}</p>
      </div>

      <div className="space-y-1.5">
        <p id={`${id}-days`} className="text-xs text-muted-foreground">{t("daysLabel")}</p>
        <SegmentedControl aria-label={t("daysLabel")} size="sm" value={answer.window}
          onValueChange={(window) => onUpdateConfig({ date_window: window })}
          options={[{ value: "future", label: t("future") }, { value: "any", label: t("anyDay") }]} />
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-foreground">
          <label htmlFor={`${id}-max`}>{t("upTo")}</label>
          <Input id={`${id}-max`} type="number" inputMode="numeric" min={1} max={DATE_MAX_DAYS_LIMIT} className="h-8 w-20 bg-muted"
            value={answer.maxDays ?? ""}
            onChange={(e) => {
              const n = e.target.value === "" ? undefined : Number(e.target.value);
              onUpdateConfig({ date_max_days: n !== undefined && Number.isFinite(n) && n > 0 ? Math.min(DATE_MAX_DAYS_LIMIT, Math.round(n)) : undefined });
            }} />
          <span>{t("daysAhead")}</span>
        </div>
        <label className={row}>
          <Checkbox checked={answer.skipClosed} onCheckedChange={(on) => onUpdateConfig({ date_skip_closed: !!on })} />
          {t("skipClosed")}<Recommended />
        </label>
      </div>

      {answer.calendar && !instagram && !messenger && (
        <p className="flex gap-1.5 rounded-lg bg-muted px-2.5 py-2 text-[11px] leading-snug text-muted-foreground">
          <Info className="mt-px size-3.5 shrink-0" aria-hidden />{t("typingFallback")}
        </p>
      )}
    </div>
  );
}
