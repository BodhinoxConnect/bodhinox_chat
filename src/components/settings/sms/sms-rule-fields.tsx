"use client";

/**
 * The SMS side of a store rule (v2.3-b), shared by the WooCommerce and Shopify editors: WhatsApp or SMS, the DLT template and what fills each
 * variable. `smsTemplateId`: null = WhatsApp, "" = SMS without a template yet.
 */

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { campaignTemplates, SetupNotice } from "@/components/broadcasts/sms/sms-steps";
import { SmsPreview } from "@/components/broadcasts/sms/sms-preview";
import { InlineError } from "@/components/ui/inline-error";
import { OptionSelect } from "@/components/ui/option-select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { STOP_LINK_FIELD } from "@/lib/commerce/variable-map";
import { fillSmsMarks } from "@/lib/sms/render";
import type { SmsTemplateDto } from "@/lib/sms/templates";
import { FormField } from "./template-form";
import { callSms, useSmsRights } from "./sms-client";

export type SmsRuleValue = { smsTemplateId: string | null; variableMap: Record<string, string> };

/** WhatsApp or SMS. Offered while SMS campaigns are on, and on a rule that sends by SMS already. */
export function RuleChannel({ value, onChange, disabled }: { value: "whatsapp" | "sms"; onChange: (channel: "whatsapp" | "sms") => void; disabled: boolean }) {
  const t = useTranslations("Integrations.commerceRules.sms");
  return (
    <SegmentedControl aria-label={t("channel")} value={value} onValueChange={(next) => { if (!disabled) onChange(next as "whatsapp" | "sms"); }}
      options={[{ value: "whatsapp", label: "WhatsApp", disabled }, { value: "sms", label: t("sms"), disabled }]} />
  );
}

export function SmsRuleFields({ id, value, onChange, fields, fieldLabel, disabled, reminders }: {
  id: string; value: SmsRuleValue; onChange: (value: SmsRuleValue) => void; fields: readonly string[]; fieldLabel: (field: string) => string; disabled: boolean;
  /** An abandoned checkout may have reminders 2 and 3, which go by WhatsApp only. */
  reminders: boolean;
}) {
  const t = useTranslations("Integrations.commerceRules.sms");
  const tr = useTranslations("Integrations.commerceRules");
  const ts = useTranslations("Campaigns.sms");
  const tt = useTranslations("Sms.templates");
  const { channels: admin } = useSmsRights();
  const [templates, setTemplates] = useState<SmsTemplateDto[] | "failed" | null>(null);
  const load = useCallback(async () => {
    const answer = await callSms<{ templates: SmsTemplateDto[] }>("templates");
    setTemplates(answer.ok ? campaignTemplates(answer.data.templates) : "failed");
  }, []);
  useEffect(() => { void load(); }, [load]);

  const list = Array.isArray(templates) ? templates : [];
  const chosen = list.find((x) => x.id === value.smsTemplateId);
  const usable = list.some((x) => x.tested_at);
  const gone = Array.isArray(templates) && !!value.smsTemplateId && !chosen;
  const error = gone ? ts("templateGone") : chosen && !chosen.tested_at ? ts("testFirst") : null;
  const map = value.variableMap;
  const promotional = chosen?.category === "promotional";
  const pick = (next: string) => {
    const template = list.find((x) => x.id === next);
    const link = template?.category === "promotional" && template.url_host === window.location.hostname ? template.variables.findIndex((v) => v.tag === "url") : -1;
    onChange({ smsTemplateId: next, variableMap: link < 0 ? {} : { [String(link + 1)]: STOP_LINK_FIELD } });
  };
  return (
    <div className="space-y-4">
      {templates === "failed" && <InlineError message={ts("loadFailed")} onRetry={() => { setTemplates(null); void load(); }} />}
      {Array.isArray(templates) && !usable && <SetupNotice title={ts(list.length ? "untestedTitle" : "noTemplateTitle")}
        body={ts(admin ? (list.length ? "untestedAdmin" : "noTemplateAdmin") : (list.length ? "untestedAgent" : "noTemplateAgent"))} link={admin} />}
      <FormField id={`${id}-sms-template`} label={ts("steps.template")} error={error}>
        <OptionSelect id={`${id}-sms-template`} className="min-h-11 sm:min-h-9" value={value.smsTemplateId ?? ""} onValueChange={pick} disabled={disabled || !list.length} invalid={!!error} placeholder={ts("templateTitle")}
          options={list.map((x) => ({ value: x.id, disabled: !x.tested_at, label: `${x.name} · ${tt(`categories.${x.category}`)}${x.tested_at ? "" : ` · ${tt("notTested")}`}` }))} />
      </FormField>
      {chosen?.variables.map((v, i) => {
        const n = String(i + 1);
        return (
          <FormField key={n} id={`${id}-sms-${n}`} label={v.name}>
            <OptionSelect id={`${id}-sms-${n}`} className="min-h-11 sm:min-h-9" value={map[n] ?? ""} disabled={disabled} placeholder={t("chooseField")}
              onValueChange={(field) => onChange({ ...value, variableMap: { ...map, [n]: field } })}
              options={[...(v.tag === "url" ? [{ value: STOP_LINK_FIELD, label: ts("stopLink") }] : []), ...fields.map((f) => ({ value: f, label: fieldLabel(f) }))]} />
          </FormField>
        );
      })}
      {chosen && <p className="text-xs text-muted-foreground">{t("emptyField")}</p>}
      {promotional && <p className="text-xs text-muted-foreground">{ts("promoRule")}</p>}
      {promotional && !Object.values(map).includes(STOP_LINK_FIELD) && (
        <div role="note" className="rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <p className="font-medium">{ts("stopTitle")}</p>
          <p>{ts(chosen?.variables.some((v) => v.tag === "url") ? "stopUseLink" : "stopNoLink")}</p>
        </div>
      )}
      {reminders && <p className="text-xs text-muted-foreground">{t("noReminders")}</p>}
      {chosen && (
        <SmsPreview emptyLabel={ts("previewEmpty")} sender={chosen.sender_header} text={(() => {
          let index = 0;
          return fillSmsMarks(chosen, () => { const field = map[String(++index)]; return field ? `[${field === STOP_LINK_FIELD ? ts("stopLink") : fieldLabel(field)}]` : `[${tr("noValue")}]`; });
        })()} />
      )}
    </div>
  );
}
