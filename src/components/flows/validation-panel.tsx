"use client";

/**
 * Validation panel — surfaces every error and warning from
 * `validateFlowForActivation`. Lives once at the bottom of the
 * editor shell so it's visible in both views (canvas + list).
 *
 * Node-scoped issues are clickable: tapping one calls
 * `requestFlash(node_key)` on the editor context. List view's
 * useEffect on `flashKey` expands + scrolls + flashes the row;
 * canvas view's useEffect pans the viewport + flashes the card.
 * Both views read the same flashKey so the panel doesn't need
 * per-view plumbing.
 *
 * Trigger-scoped issues are NOT clickable from canvas — trigger
 * config is a list-only panel (it's a flat form, not a graph
 * concept). User can switch to List to address them.
 */

import { ChevronRight, CircleAlert, CircleCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import type { ValidationIssue } from "@/lib/flows/validate";
import { useFlowEditor } from "./flow-editor-state";

export function ValidationPanel() {
  const { issues, requestFlash } = useFlowEditor();
  const t = useTranslations("Flows.validation");

  if (issues.length === 0) {
    // Slate-950 base + emerald accents so the panel stays readable when
    // sticky-positioned over scrolled-behind node cards (a translucent
    // bg-emerald-500/10 would bleed through ugly).
    return (
      <div className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
        <CircleCheck className="h-4 w-4 shrink-0" />
        {t("noIssues")}
      </div>
    );
  }
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  return (
    // A soft tinted card, as the Inbox shows a notice: no hard border, a chevron that turns when it opens.
    <details
      className={cn(
        "group rounded-xl",
        errors.length > 0 ? "bg-red-500/[0.07]" : "bg-amber-500/[0.09]",
      )}
    >
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2 text-[13px] font-medium text-foreground focus-visible:outline-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90" />
        <CircleAlert aria-hidden className={cn("size-4 shrink-0", errors.length > 0 ? "text-red-600 dark:text-red-400" : "text-amber-600 dark:text-amber-400")} />
        {t("summary", { errorCount: errors.length, warningCount: warnings.length })}
      </summary>
      <div className="slim-scroll flex max-h-40 flex-col gap-0.5 overflow-y-auto px-2 pb-2">
        {issues.map((i, ix) => (
          <IssueLine key={ix} issue={i} onJump={requestFlash} t={t} />
        ))}
      </div>
    </details>
  );
}

/**
 * Exported so the per-node card (list view) and the trigger panel
 * can render the same "icon + node key chip + message" formatting
 * for their own per-row issue lists without re-implementing the
 * tone / icon / accessibility logic.
 */
/**
 * An issue its own control shows, so lists skip it: a button or list option without a next step ("Choose what
 * happens next"), "skip if known", what a condition rule tests, and the map pin's own fields (A05). Those A05
 * settings show errors only (useFieldIssue), so their warnings stay in the lists.
 */
export function shownInPlace(issue: ValidationIssue, nodeType?: string): boolean {
  const field = issue.field ?? "";
  // What a flow file left open has its own note (to-fill-note.tsx).
  return issue.code === "toFill" || /^(buttons|rows|sections)\.\d+(\.rows\.\d+)?\.next_node_key$/.test(field)
    || (issue.severity === "error" && (
      (nodeType === "collect_input" && field === "skip_if_known")
      || (nodeType === "condition" && /^(rules\.\d+\.)?subject_key$/.test(field))
      || (nodeType === "send_location" && /^(latitude|name|address)$/.test(field))
      || (nodeType === "send_sms" && /^(sms_template_id|values\..+)$/.test(field))));
}

export function IssueLine({
  issue,
  onJump,
  t,
}: {
  issue: ValidationIssue;
  onJump?: (key: string) => void;
  t?: ReturnType<typeof useTranslations>;
}) {
  const tone =
    issue.severity === "error" ? "text-red-700 dark:text-red-300" : "text-amber-800 dark:text-amber-300";
  const iconTone =
    issue.severity === "error" ? "text-red-600 dark:text-red-400" : "text-amber-600 dark:text-amber-400";
  const body = (
    <>
      <CircleAlert className={cn("mt-0.5 h-3 w-3 shrink-0", iconTone)} />
      <span className="min-w-0 flex-1">
        {issue.message}
      </span>
    </>
  );

  // Only node-scoped issues can jump; trigger-scoped issues have no
  // destination (the trigger panel is list-only and already at the
  // top of that view).
  if (issue.node_key && onJump) {
    return (
      <button
        type="button"
        onClick={() => onJump(issue.node_key!)}
        className={cn(
          "flex w-full items-start gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-muted/60",
          tone,
        )}
        aria-label={t ? t("jumpToNode", { key: issue.node_key! }) : `Jump to node ${issue.node_key}`}
      >
        {body}
      </button>
    );
  }
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-md px-2 py-1 text-xs",
        tone,
      )}
    >
      {body}
    </div>
  );
}
