"use client";

/**
 * The backup SMS of a "Send template" step (v2.3-d), kept in config.fallback_rule. Shown while the server offers it (backup_sms) and the build has
 * its screens; otherwise the step keeps its rule untouched. The full check comes from the server when the flow goes live (publishIssues).
 */

import { useState } from "react";
import { useTranslations } from "next-intl";

import { fallbackBody, fallbackProblem, FallbackRuleForm, toFallbackForm, type FallbackForm } from "@/components/sms/fallback-rule";
import { countsAsMarketing, fallbackSteps, sendFallbackEmailUiEnabled, sendFallbackUiEnabled, type SavedFallback } from "@/lib/fallback/flag";
import { hasSendFailurePort } from "@/lib/flows/send-failure-port";
import { useOptionalFlowEditor } from "../flow-editor-state";
import { sampleText } from "../flow-preview";
import type { BuilderNode } from "../shared";
import { TextRow } from "./fields";
import { VariablePicker } from "./variable-picker";

const KINDS = ["static", "stop_link"] as const;
const EMPTY: FallbackForm = { templateId: "", values: {}, onMarketingLimit: false, optOutInText: false };

/** The step's rule as the form holds it; null for none. A draft is stored as it was sent, so one the form cannot read starts empty. */
export function stepFallback(raw: unknown): FallbackForm | null {
  if (raw === undefined || raw === null) return null;
  const { steps, on_marketing_limit } = raw as Partial<SavedFallback["rule"]>;
  const list = (Array.isArray(steps) ? steps : []) as NonNullable<SavedFallback["rule"]["steps"][number]>[];
  const step = list.find((s) => s?.channel === "sms"), email = list.find((s) => s?.channel === "email");
  const readable = typeof step?.template_id === "string" && !!step.values && typeof step.values === "object"
    && Object.values(step.values).every((v) => v?.type === "stop_link" || typeof v?.value === "string");
  // The email part (v2.3-e) stays as it is while no field shows it.
  const mail = !sendFallbackEmailUiEnabled() || (typeof email?.subject === "string" && typeof email.text === "string" && !!email.values && typeof email.values === "object"
    && Object.values(email.values).every((v) => v?.type === "static" && typeof v.value === "string"));
  const kept = fallbackSteps(readable ? step : undefined, mail ? email : undefined);
  return kept ? toFallbackForm({ rule: { steps: kept, on_marketing_limit: on_marketing_limit === true } }) : EMPTY;
}

/** Give it the step's key: what is switched on without a template yet lives here only. */
export function BackupSmsFields({ node, allNodes, category, onUpdateConfig }: {
  node: BuilderNode; allNodes: BuilderNode[];
  /** Of the WhatsApp template. */
  category: string | null | undefined;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
}) {
  const t = useTranslations("Sms.backup");
  const tv = useTranslations("Validation.flows");
  const editor = useOptionalFlowEditor();
  const [started, setStarted] = useState<FallbackForm | null>(null);
  if (!editor?.backupSms || !sendFallbackUiEnabled()) return null;

  const stored = stepFallback(node.config.fallback_rule);
  // An SMS that has no template yet beside an email: the step has the email only.
  const value = stored?.smsOff && started ? { ...stored, smsOff: undefined } : stored ?? started;
  const problem = fallbackProblem(value);
  const refused = (field: string) => editor.publishIssues.find((i) => i.severity === "error" && i.node_key === node.node_key && i.field === field)?.message;
  // The step keeps one entry for each quick reply button of its template. Nobody can tap one in an SMS, so only a timeout (nodeTimeout) lets the flow go on.
  const { buttons, timeout_minutes, after_timeout } = node.config;
  const endsHere = Array.isArray(buttons) && buttons.length > 0 && !(typeof timeout_minutes === "number" && after_timeout);
  // About an email that is not complete the server says it without a field; the form says where.
  const whole = value && !problem?.field?.startsWith("email") && refused("fallback_rule");
  return (
    <div className="space-y-2">
      <FallbackRuleForm value={value} marketing={countsAsMarketing(category)} kinds={KINDS} confirmStop={false}
        onChange={(next) => {
          const rule = fallbackBody(next)?.rule;
          setStarted(next && (!rule || (!next.smsOff && !next.templateId)) ? next : null);
          onUpdateConfig({ fallback_rule: rule });
        }}
        errorAt={(field) => refused(`fallback_rule.${field}`) ?? (problem?.field === field ? tv(problem.code, { name: field.replace("values.", "") }) : undefined)}
        sampleOf={(v) => (v.type === "static" ? sampleText(v.value) : "")}
        renderText={(row) => <TextRow {...row} variables={{ nodes: allNodes, currentKey: node.node_key }} />}
        renderPicker={(id, insert) => <VariablePicker id={id} nodes={allNodes} currentKey={node.node_key} onInsert={insert} />} />
      {whole && <p role="alert" className="text-xs text-destructive">{whole}</p>}
      {value && (editor.sendFailurePath || hasSendFailurePort(node)) && <p className="text-xs text-muted-foreground">{t(value.email ? "failedPathAny" : "failedPath")}</p>}
      {value && endsHere && <p className="text-xs text-muted-foreground">{t(value.email ? "noTapAny" : "noTap")}</p>}
    </div>
  );
}
