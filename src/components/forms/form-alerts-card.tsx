"use client";

// Backlog 186: which submissions of a form the team is told about (GET and PUT .../alerts, FORM_ALERTS_ENABLED). Used by the
// WhatsApp form and the web form editor; saved by itself, because a published WhatsApp form is locked. Draws nothing while the
// switch is off (the server answers 404).
import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { GroupedList, GroupedListField, groupedInput, groupedSelect } from "@/components/ui/grouped-list";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import { authFetch } from "@/lib/auth/client";
import type { FormAlertSettings } from "@/lib/whatsapp/forms/alerts";

export interface AlertDraft { on: boolean; ratingField: string; ratingMax: string }

export const alertDraftOf = (s: FormAlertSettings): AlertDraft => ({ on: s.on, ratingField: s.ratingField ?? "", ratingMax: s.ratingMax === null ? "" : String(s.ratingMax) });

/** The PUT body, or null when the limit is not a whole number from 0 to 100. */
export function alertRequest(draft: AlertDraft): Omit<FormAlertSettings, "fields"> | null {
  if (!draft.ratingField) return { on: draft.on, ratingField: null, ratingMax: null };
  if (!/^\d{1,3}$/.test(draft.ratingMax.trim()) || Number(draft.ratingMax) > 100) return null;
  return { on: draft.on, ratingField: draft.ratingField, ratingMax: Number(draft.ratingMax) };
}

export function FormAlertFields({ kind, draft, fields, disabled, onChange }: {
  kind: "whatsapp" | "web"; draft: AlertDraft; fields: FormAlertSettings["fields"]; disabled: boolean; onChange: (patch: Partial<AlertDraft>) => void;
}) {
  const t = useTranslations("FormAlerts");
  const invalid = alertRequest(draft) === null;
  return (
    <GroupedList header={t("title")}>
      <GroupedListField label={t("on")} labelId="form-alert-on-label" hint={<span id="form-alert-on-hint">{t(kind === "web" ? "onHintWeb" : "onHint")}</span>}>
        <Switch checked={draft.on} disabled={disabled} aria-labelledby="form-alert-on-label" aria-describedby="form-alert-on-hint"
          onCheckedChange={(on) => onChange({ on })} />
      </GroupedListField>
      <GroupedListField label={t("ratingField")} htmlFor="form-alert-field" hint={t("ratingHint")}>
        <OptionSelect id="form-alert-field" fit className={groupedSelect} value={draft.ratingField} disabled={disabled || fields.length === 0}
          onValueChange={(ratingField) => onChange({ ratingField })}
          options={[{ value: "", label: t("off") }, ...fields.map((f) => ({ value: f.id, label: f.label }))]} />
      </GroupedListField>
      {draft.ratingField && (
        <GroupedListField label={t("ratingMax")} htmlFor="form-alert-max" error={invalid && draft.ratingMax ? t("ratingMaxInvalid") : ""}>
          <Input id="form-alert-max" inputMode="numeric" maxLength={3} value={draft.ratingMax} readOnly={disabled} aria-invalid={invalid}
            onChange={(e) => onChange({ ratingMax: e.target.value })} className={groupedInput} />
        </GroupedListField>
      )}
    </GroupedList>
  );
}

export function FormAlertsCard({ kind, formId, canManage }: { kind: "whatsapp" | "web"; formId: string; canManage: boolean }) {
  const t = useTranslations("FormAlerts");
  const tf = useTranslations("Forms.builder");
  const url = `/api/${kind === "web" ? "web-forms" : "whatsapp/forms"}/${formId}/alerts`;
  const [saved, setSaved] = useState<FormAlertSettings | null>(null);
  const [draft, setDraft] = useState<AlertDraft | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const show = (alerts: FormAlertSettings) => { setSaved(alerts); setDraft(alertDraftOf(alerts)); };
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch(url, { cache: "no-store" });
      if (res.status === 404) return;
      if (!res.ok) throw new Error();
      show(((await res.json()) as { alerts: FormAlertSettings }).alerts);
    } catch {
      setFailed(true);
    }
  }, [url]);
  useEffect(() => { void load(); }, [load]);

  if (failed) return <InlineError message={t("loadFailed")} onRetry={() => void load()} />;
  if (!saved || !draft) return null;
  const body = alertRequest(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(alertDraftOf(saved));

  async function save() {
    setBusy(true);
    try {
      const res = await authFetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error();
      show(((await res.json()) as { alerts: FormAlertSettings }).alerts);
      toast.success(t("saved"));
    } catch {
      toast.error(t("saveFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section data-testid="form-alerts" aria-label={t("title")} className="space-y-3">
      <FormAlertFields kind={kind} draft={draft} fields={saved.fields} disabled={!canManage || busy} onChange={(patch) => setDraft({ ...draft, ...patch })} />
      {canManage && (
        <div className="flex justify-end">
          <Button type="button" size="sm" disabled={busy || !dirty || !body} onClick={() => void save()}>
            {busy && <Loader2 className="animate-spin" aria-hidden />} {tf("save")}
          </Button>
        </div>
      )}
    </section>
  );
}
