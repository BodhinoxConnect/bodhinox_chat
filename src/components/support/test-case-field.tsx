"use client";

// Khaga Support's "Test case ID" field in the Send box (the annotate bar's box and Home's notes section),
// for internal testing workspaces only: the server says so (GET /api/support/drafts answers testCases:
// true) and the field shows only then and only when a saved note is a bug. Hiding it is not the control:
// the server refuses the key everywhere else. The id is upper-cased, its shape checked in the browser, then
// checked with the server 400 ms after typing stops and on blur (POST /api/support/test-cases/check, which
// asks the support app). Send waits for a valid id; "Send without it" sends with none. Everything here sits
// inside the Send box, which carries data-khaga-support.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CheckCircle2, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { moduleTitle, normalizeTestCaseId, TEST_CASE_ID } from "@/lib/support/quality-hub";
import { supportApi, type TestCaseCheckView, type TestCaseStatus } from "./support-api";

export const TEST_CASE_MAX = 16;
const DEBOUNCE_MS = 400;

export type FieldStatus = "empty" | "shape" | "checking" | TestCaseStatus;

/** The field's state for a value, before any check: empty, a wrong shape, or waiting to be checked. */
export function localStatus(value: string): "empty" | "shape" | "checking" {
  if (!value) return "empty";
  return TEST_CASE_ID.test(value) ? "checking" : "shape";
}

/** A send refused by the server with a test case code: the field state it means, or null for any other code. */
export function refusalStatus(code: string): TestCaseStatus | null {
  return ({ test_case_unknown: "unknown", test_case_module: "wrong_module", test_case_mixed: "mixed", test_case_unavailable: "unavailable" } as const)[
    code as "test_case_unknown"] ?? null;
}

/** Send waits while the field holds anything that is not a checked id. */
export const blocksSend = (value: string, status: FieldStatus) => value !== "" && status !== "ok";

export interface TestCaseControl {
  value: string; status: FieldStatus; result: TestCaseCheckView | null;
  /** Send is disabled. */
  blocks: boolean;
  /** The checked id to send, or null. */
  sendId: string | null;
  change: (v: string) => void; blur: () => void; retry: () => void; clear: () => void;
  /** A send refused with a test case code: show it in the field. True when it was one. */
  refuse: (code: string) => boolean;
}

/** The field's state and checks, for the bug notes `draftIds` (null when the field is not shown). */
export function useTestCase(draftIds: string[] | null): TestCaseControl | null {
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<FieldStatus>("empty");
  const [result, setResult] = useState<TestCaseCheckView | null>(null);
  const key = draftIds?.join(",") ?? "";
  const seq = useRef(0);
  const checked = useRef<string | null>(null);

  const check = useCallback((id: string, force = false) => {
    if (!draftIds?.length || !TEST_CASE_ID.test(id)) return;
    const what = `${id}|${key}`;
    if (!force && checked.current === what) return;
    checked.current = what;
    const n = ++seq.current;
    setStatus("checking");
    supportApi.checkTestCase(id, draftIds).then(
      (r) => { if (n === seq.current) { setResult(r); setStatus(r.status); } },
      () => { if (n === seq.current) { setResult(null); setStatus("unavailable"); } },
    );
  }, [draftIds, key]);

  // 400 ms after typing stops, and again when the notes change.
  useEffect(() => {
    if (!draftIds || !TEST_CASE_ID.test(value)) return;
    const id = window.setTimeout(() => check(value), DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [value, key, draftIds, check]);

  return useMemo(() => {
    if (!draftIds) return null;
    return {
      value, status, result, blocks: blocksSend(value, status), sendId: value && status === "ok" ? value : null,
      change: (v: string) => {
        const next = normalizeTestCaseId(v).slice(0, TEST_CASE_MAX);
        seq.current++;
        checked.current = null;
        setValue(next);
        setResult(null);
        setStatus(localStatus(next));
      },
      blur: () => check(value),
      retry: () => check(value, true),
      clear: () => { seq.current++; checked.current = null; setValue(""); setResult(null); setStatus("empty"); },
      refuse: (code: string) => {
        const s = refusalStatus(code);
        if (!s) return false;
        checked.current = null;
        setStatus(s);
        return true;
      },
    };
  }, [draftIds, value, status, result, check]);
}

/** The field: label, input and one status line (test ids khaga-test-case and khaga-test-case-status). */
export function TestCaseField({ control, tone, disabled, onSkip }: {
  control: TestCaseControl; tone: "dark" | "light"; disabled: boolean; onSkip: () => void;
}) {
  const t = useTranslations("KhagaSupport.testCase");
  const { value, status, result } = control;
  const dark = tone === "dark";
  const tc = result?.testCase;
  const page = result?.pageModules?.[0];
  const muted = dark ? "text-white/60" : "text-muted-foreground";
  const bad = dark ? "text-red-300" : "text-destructive";
  const link = cn("rounded font-semibold underline-offset-2 hover:underline disabled:opacity-50", dark ? "text-white" : "text-primary");

  let line: React.ReactNode = null;
  let alert = false;
  switch (status) {
    case "empty": line = <span className={muted}>{t("hint")}</span>; break;
    case "shape": line = <span className={bad}>{t("shape")}</span>; break;
    case "checking": line = <span className={cn(muted, "inline-flex items-center gap-1")}><Loader2 className="size-3 animate-spin" />{t("checking")}</span>; break;
    case "ok": line = (
      <span className={cn("inline-flex min-w-0 items-start gap-1", dark ? "text-emerald-300" : "text-emerald-700 dark:text-emerald-400")}>
        <CheckCircle2 className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 break-words">{tc ? `${tc.id} · ${tc.title} · ${tc.module.title}` : value}</span>
      </span>
    ); break;
    case "unknown": alert = true; line = <span className={bad}>{t("unknown")}</span>; break;
    case "wrong_module": alert = true; line = (
      <span className={bad}>{page
        ? t("wrongModule", { id: value, module: tc?.module.title ?? "", page: moduleTitle(page) })
        : t("wrongModuleNone", { id: value, module: tc?.module.title ?? "" })}</span>
    ); break;
    case "mixed": alert = true; line = <span className={bad}>{t("mixed")}</span>; break;
    case "not_allowed": alert = true; line = <span className={bad}>{t("notAllowed")}</span>; break;
    case "unavailable": alert = true; line = (
      <span className={bad}>
        {t("unavailable")}{" "}
        <button type="button" onClick={control.retry} disabled={disabled} className={link}>{t("retry")}</button>
        {" · "}
        <button type="button" onClick={onSkip} disabled={disabled} data-testid="khaga-test-case-skip" className={link}>{t("sendWithout")}</button>
      </span>
    ); break;
  }

  return (
    <div className="mt-2">
      <label className={cn("block px-1 text-[11px] font-semibold", dark ? "text-white/80" : "text-muted-foreground")}>
        {t("label")}
        <input
          value={value}
          maxLength={TEST_CASE_MAX}
          disabled={disabled}
          onChange={(e) => control.change(e.target.value)}
          onBlur={control.blur}
          placeholder={t("placeholder")}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={alert || status === "shape" ? true : undefined}
          data-testid="khaga-test-case"
          className={cn(
            "mt-1 block h-9 w-full rounded-xl px-3 font-mono text-[13px] font-normal uppercase outline-none disabled:opacity-60",
            dark ? "cursor-text bg-white/10 text-white placeholder:text-white/45 focus-visible:ring-2 focus-visible:ring-white/40"
              : "bg-muted placeholder:text-muted-foreground focus-visible:ring-primary/40 focus-visible:ring-2",
          )}
        />
      </label>
      <p data-testid="khaga-test-case-status" data-status={status} role={alert ? "alert" : undefined} aria-live="polite"
        className="mt-1 px-1 text-[12px] leading-snug">{line}</p>
    </div>
  );
}
