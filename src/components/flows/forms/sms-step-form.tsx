"use client";

/**
 * Settings of the Send SMS step (send_sms, v2.3-b): an approved DLT template and a value for each of its variables.
 * Reuses the campaign wizard's notices, texts and preview. A copy of the template is kept in the step, so the step still
 * reads well when the list cannot be loaded; what is sent is always the saved template.
 */

import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";

import { SmsPreview } from "@/components/broadcasts/sms/sms-preview";
import { campaignTemplates, SetupNotice } from "@/components/broadcasts/sms/sms-steps";
import { callSms, useSmsErrorText, useSmsRights } from "@/components/settings/sms/sms-client";
import { InlineError } from "@/components/ui/inline-error";
import { OptionSelect } from "@/components/ui/option-select";
import { hasPlaceholder, smsStepTemplate, smsStepText, smsStepValues, type SmsStepTemplate, type SmsStepValue } from "@/lib/flows/sms-step";
import { smsValueProblem } from "@/lib/sms/render";
import type { SmsTemplateDto } from "@/lib/sms/templates";
import type { SmsVariable } from "@/lib/sms/types";
import { sampleText } from "../flow-preview";
import type { BuilderNode } from "../shared";
import { FieldError, NextNodeRow, TextRow, useFieldIssue } from "./fields";

const copyOf = ({ name, body, category, variables, url_host }: SmsStepTemplate): SmsStepTemplate => ({ name, body, category, variables, url_host });

/** The values a newly picked template starts with: what was typed for a variable of the same name, and our stop link in a promotional one made for it. */
export function startValues(template: SmsStepTemplate, before: Record<string, SmsStepValue>, host: string): Record<string, SmsStepValue> {
  const link = template.category === "promotional" && template.url_host === host ? template.variables.find((v) => v.tag === "url")?.name : undefined;
  return Object.fromEntries(template.variables.map((v) => {
    const kept = Object.hasOwn(before, v.name) ? before[v.name] : undefined;
    if (kept?.type === "static" && kept.value.trim()) return [v.name, kept];
    return [v.name, v.name === link ? { type: "stop_link" as const } : { type: "static" as const, value: "" }];
  }));
}

function ValueRow({ node, allNodes, variable, template, value, onChange }: {
  node: BuilderNode; allNodes: BuilderNode[]; variable: SmsVariable; template: SmsStepTemplate; value: SmsStepValue; onChange: (value: SmsStepValue) => void;
}) {
  const t = useTranslations("Campaigns.sms");
  const tp = useTranslations("Broadcasts.wizard.personalize");
  const tf = useTranslations("Flows.builder.smsForm");
  const hints = useTranslations("Sms.test.hints");
  const errorText = useSmsErrorText();
  const id = useId();
  const issue = useFieldIssue(node.node_key, `values.${variable.name}`);
  // A placeholder is judged with the sample person's value; what the real person has is checked at the send.
  const sample = value.type === "static" && hasPlaceholder(value.value) ? sampleText(value.value) : "";
  const sampleProblem = sample && !hasPlaceholder(sample) ? smsValueProblem(template, variable, sample, true) : null;
  return (
    <div className="space-y-1.5">
      {variable.tag === "url" && (
        <div>
          <label htmlFor={`${id}-source`} className="mb-1 block text-xs text-muted-foreground">{variable.name}</label>
          <OptionSelect id={`${id}-source`} value={value.type} onValueChange={(type) => onChange(type === "stop_link" ? { type } : { type: "static", value: "" })}
            options={[{ value: "static", label: tp("typeStatic") }, { value: "stop_link", label: t("stopLink") }]} />
        </div>
      )}
      {value.type === "stop_link" ? (
        <>
          <p className="text-xs text-muted-foreground">{t("stopLinkHint", { host: template.url_host ?? "" })}</p>
          <FieldError id={`${id}-link-error`} message={issue} />
        </>
      ) : (
        <>
          <TextRow label={variable.tag === "url" ? tp("staticValue") : variable.name} value={value.value} onChange={(text) => onChange({ type: "static", value: text })}
            variables={{ nodes: allNodes, currentKey: node.node_key }} error={issue} />
          <p className="text-xs text-muted-foreground">{hints(variable.tag, { host: template.url_host ?? "", max: 40 })}</p>
          {sampleProblem && <p role="status" className="text-xs text-amber-700 dark:text-amber-400">{tf("sampleProblem", { reason: errorText(sampleProblem) })}</p>}
        </>
      )}
    </div>
  );
}

export function SmsStepForm({ node, allNodes, onUpdateConfig, t }: {
  node: BuilderNode;
  allNodes: BuilderNode[];
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const ts = useTranslations("Campaigns.sms");
  const tt = useTranslations("Sms.templates");
  const id = useId();
  const { channels: admin } = useSmsRights();
  const [templates, setTemplates] = useState<SmsTemplateDto[] | "failed" | null>(null);
  const load = useCallback(async () => {
    const answer = await callSms<{ templates: SmsTemplateDto[] }>("templates");
    setTemplates(answer.ok ? campaignTemplates(answer.data.templates) : "failed");
  }, []);
  useEffect(() => { void load(); }, [load]);

  const cfg = node.config;
  const chosenId = typeof cfg.sms_template_id === "string" ? cfg.sms_template_id : "";
  const list = Array.isArray(templates) ? templates : [];
  const listed = list.find((x) => x.id === chosenId);
  // An edited template shows as it is now; the next change to the step keeps that copy.
  const template = listed ? copyOf(listed) : smsStepTemplate(cfg);
  const values = smsStepValues(cfg);
  const issue = useFieldIssue(node.node_key, "sms_template_id");
  const gone = Array.isArray(templates) && chosenId !== "" && !listed;
  const untested = listed && !listed.tested_at;
  const error = gone ? ts("templateGone") : untested ? ts("testFirst") : issue;
  const none = Array.isArray(templates) && !list.length;
  const noneTested = list.length > 0 && !list.some((x) => x.tested_at);
  const promotional = template?.category === "promotional";
  const canStop = template?.variables.some((v) => values[v.name]?.type === "stop_link");

  const pick = (next: string) => {
    const picked = list.find((x) => x.id === next);
    if (picked) onUpdateConfig({ sms_template_id: picked.id, template: copyOf(picked), values: startValues(picked, values, window.location.hostname) });
  };
  const set = (name: string, value: SmsStepValue) => onUpdateConfig({ template, values: { ...values, [name]: value } });

  return (
    <>
      {templates === "failed" && <InlineError message={ts("loadFailed")} onRetry={() => { setTemplates(null); void load(); }} />}
      {(none || noneTested) && <SetupNotice title={ts(none ? "noTemplateTitle" : "untestedTitle")}
        body={ts(admin ? (none ? "noTemplateAdmin" : "untestedAdmin") : (none ? "noTemplateAgent" : "untestedAgent"))} link={admin} />}
      <div>
        <label htmlFor={`${id}-template`} className="mb-1 block text-xs text-muted-foreground">{ts("steps.template")}</label>
        <OptionSelect id={`${id}-template`} value={chosenId} onValueChange={pick} disabled={!list.length} invalid={!!error} placeholder={ts("templateTitle")}
          options={[
            ...(chosenId && !listed ? [{ value: chosenId, label: template?.name ?? chosenId, disabled: true }] : []),
            ...list.map((x) => ({ value: x.id, disabled: !x.tested_at, label: `${x.name} · ${tt(`categories.${x.category}`)}${x.tested_at ? "" : ` · ${tt("notTested")}`}` })),
          ]} />
        <FieldError id={`${id}-template-error`} message={error} />
      </div>
      {template?.variables.map((v) => (
        <ValueRow key={`${chosenId}:${v.name}`} node={node} allNodes={allNodes} variable={v} template={template}
          value={Object.hasOwn(values, v.name) ? values[v.name] : { type: "static", value: "" }} onChange={(value) => set(v.name, value)} />
      ))}
      {promotional && <p className="text-xs text-muted-foreground">{ts("promoRule")}</p>}
      {promotional && !canStop && (
        <div role="note" className="rounded-xl bg-amber-500/10 px-2.5 py-2 text-xs text-amber-700 dark:text-amber-300">
          <p className="font-medium">{ts("stopTitle")}</p>
          <p>{ts(template?.variables.some((v) => v.tag === "url") ? "stopUseLink" : "stopNoLink")}</p>
        </div>
      )}
      {template && <SmsPreview text={smsStepText({ ...cfg, template }, sampleText)} sender={listed?.sender_header} emptyLabel={ts("previewEmpty")} />}
      <NextNodeRow value={typeof cfg.next_node_key === "string" ? cfg.next_node_key : ""} allNodes={allNodes} currentKey={node.node_key}
        onChange={(v) => onUpdateConfig({ next_node_key: v })} label={t("advancesTo")} />
    </>
  );
}
