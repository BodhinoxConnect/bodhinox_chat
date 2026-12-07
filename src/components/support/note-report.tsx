"use client";

// Khaga Support page notes: the member's structured report beside the free note (support-link/v1
// annotation "report"): what kind of note it is (Bug / Idea / Question) and three short, optional
// answers. Emails and phone numbers are not sent (the server drops them), so a field that has one asks
// the member to take it out instead of losing it silently.

import { useTranslations } from "next-intl";
import { LOCATION_LIMITS, looksPersonal, REPORT_KINDS, type AnnotationReport, type ReportKind } from "@/lib/support/annotation-location";
import { cn } from "@/lib/utils";

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
const FIELDS = ["did", "expected", "happened"] as const;
type Field = (typeof FIELDS)[number];

export interface ReportDraft { kind: ReportKind; did: string; expected: string; happened: string }

export const emptyReport = (): ReportDraft => ({ kind: "bug", did: "", expected: "", happened: "" });

/** A field the member must change before saving: it holds an email address or a phone number. */
export const reportFieldBlocked = (v: string) => looksPersonal(v);
export const reportBlocked = (r: ReportDraft) => FIELDS.some((f) => reportFieldBlocked(r[f]));

const oneLine = (v: string) => {
  const s = v.replace(/\s+/g, " ").trim().slice(0, LOCATION_LIMITS.report);
  return s || null;
};

/** The report as the note saves it. */
export function reportOf(r: ReportDraft): AnnotationReport {
  return { kind: r.kind, did: oneLine(r.did), expected: oneLine(r.expected), happened: oneLine(r.happened) };
}

/** Bug / Idea / Question as one segmented control. */
export function NoteKindPicker({ value, onChange }: { value: ReportKind; onChange: (kind: ReportKind) => void }) {
  const t = useTranslations("KhagaSupport");
  return (
    <div role="radiogroup" aria-label={t("report.kindLabel")} data-testid="khaga-note-kind"
      className="bg-muted mb-2 grid grid-cols-3 gap-0.5 rounded-lg p-0.5">
      {REPORT_KINDS.map((kind) => (
        <button key={kind} type="button" role="radio" aria-checked={value === kind} onClick={() => onChange(kind)}
          className={cn("h-7 rounded-md text-[12px] font-medium transition-colors", FOCUS,
            value === kind ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
          {t(`report.kinds.${kind}`)}
        </button>
      ))}
    </div>
  );
}

/** The three short, optional answers under the note. */
export function NoteReportFields({ value, onChange }: { value: ReportDraft; onChange: (next: ReportDraft) => void }) {
  const t = useTranslations("KhagaSupport");
  const set = (field: Field, v: string) => onChange({ ...value, [field]: v });
  return (
    <div className="mt-2 space-y-1" data-testid="khaga-note-report">
      {FIELDS.map((field) => {
        const blocked = reportFieldBlocked(value[field]);
        return (
          <div key={field}>
            <input
              value={value[field]}
              maxLength={LOCATION_LIMITS.report}
              placeholder={t(`report.${field}`)}
              aria-label={t(`report.${field}`)}
              aria-invalid={blocked || undefined}
              onChange={(e) => set(field, e.target.value)}
              className={cn("bg-muted placeholder:text-muted-foreground block h-8 w-full rounded-lg px-3 text-[12px]", FOCUS,
                blocked && "ring-destructive/60 ring-1")}
            />
            {blocked && <p className="text-destructive mt-0.5 px-1 text-[11px]">{t("report.noPersonal")}</p>}
          </div>
        );
      })}
    </div>
  );
}
