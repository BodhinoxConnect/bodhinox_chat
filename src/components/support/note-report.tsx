"use client";

// Khaga Support page notes: the member's structured report beside the free note (support-link/v1
// annotation "report"): what kind of note it is (Bug / Feature / Question; the wire value of Feature
// stays "idea") and, for a bug only, two short optional answers (what they expected, what happened
// instead). The note itself is the first question ("What's wrong?" / "What would you like to see?" /
// "What's your question?"). New notes send did: null; older notes with did still display it.
// Emails and phone numbers are not sent (the server drops them), so a field that has one asks the
// member to take it out instead of losing it silently.

import { useTranslations } from "next-intl";
import { LOCATION_LIMITS, looksPersonal, REPORT_KINDS, type AnnotationReport, type ReportKind } from "@/lib/support/annotation-location";
import { cn } from "@/lib/utils";

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
const FIELDS = ["expected", "happened"] as const;
type Field = (typeof FIELDS)[number];

/** What the card holds while the member writes; switching the kind keeps what was typed. */
export interface ReportDraft { kind: ReportKind; expected: string; happened: string }

export const emptyReport = (): ReportDraft => ({ kind: "bug", expected: "", happened: "" });

/** A field the member must change before saving: it holds an email address or a phone number. */
export const reportFieldBlocked = (v: string) => looksPersonal(v);
/** Only the fields the card shows count: a bug's two answers. */
export const reportBlocked = (r: ReportDraft) => r.kind === "bug" && FIELDS.some((f) => reportFieldBlocked(r[f]));

const oneLine = (v: string) => {
  const s = v.replace(/\s+/g, " ").trim().slice(0, LOCATION_LIMITS.report);
  return s || null;
};

/** The report as the note saves it: a bug's two answers, nothing else (did is no longer asked). */
export function reportOf(r: ReportDraft): AnnotationReport {
  const bug = r.kind === "bug";
  return { kind: r.kind, did: null, expected: bug ? oneLine(r.expected) : null, happened: bug ? oneLine(r.happened) : null };
}

/** Bug / Feature / Question as one segmented control. */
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

/** A bug's two short, optional answers under the note; nothing for a feature or a question. */
export function NoteReportFields({ value, onChange }: { value: ReportDraft; onChange: (next: ReportDraft) => void }) {
  const t = useTranslations("KhagaSupport");
  const set = (field: Field, v: string) => onChange({ ...value, [field]: v });
  if (value.kind !== "bug") return null;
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
