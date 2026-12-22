"use client";

// Forms > Web forms: how many days finished answers with no contact are kept.

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ANSWER_RETENTION_DAYS } from "@/lib/web-forms/config";
import { getWebFormSettings, saveWebFormSettings } from "./web-form-api";

const { min, max } = ANSWER_RETENTION_DAYS;

/** The typed days, or null when it is not a whole number in range. */
export function parseRetentionDays(text: string): number | null {
  const value = Number(text);
  return text.trim() && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/** Everyone sees it, admins change it; hidden when it cannot be read. */
export function AnswerRetention({ canManage }: { canManage: boolean }) {
  const [days, setDays] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    getWebFormSettings().then((value) => { if (!cancelled) setDays(value); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  return days === null ? null : <AnswerRetentionForm initialDays={String(days)} canManage={canManage} />;
}

export function AnswerRetentionForm({ initialDays, canManage }: { initialDays: string; canManage: boolean }) {
  const t = useTranslations("WebForms.list");
  const [days, setDays] = useState(initialDays);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<"retentionInvalid" | "retentionError" | null>(null);

  async function save() {
    if (saving) return;
    const value = parseRetentionDays(days);
    setSaved(false);
    setError(value === null ? "retentionInvalid" : null);
    if (value === null) return;
    setSaving(true);
    try {
      const result = await saveWebFormSettings(value);
      if (result === "saved") setSaved(true);
      else setError(result === "invalid" ? "retentionInvalid" : "retentionError");
    } catch {
      setError("retentionError");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="space-y-3 rounded-xl border border-border p-4" noValidate onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="space-y-0.5">
        <h2 className="text-sm font-medium">{t("retentionTitle")}</h2>
        <p id="web-form-retention-help" className="text-xs text-muted-foreground">{t("retentionHelp")}</p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1.5">
          <Label htmlFor="web-form-retention">{t("retentionDays")}</Label>
          <Input id="web-form-retention" type="number" inputMode="numeric" min={min} max={max} step={1} className="w-28" value={days}
            disabled={!canManage || saving} aria-invalid={error === "retentionInvalid"}
            aria-describedby={error ? "web-form-retention-help web-form-retention-error" : "web-form-retention-help"}
            onChange={(e) => { setDays(e.target.value); setSaved(false); setError(null); }} />
        </div>
        {canManage && (
          <Button type="submit" variant="outline" disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {t("retentionSave")}
          </Button>
        )}
        {saved && <p role="status" className="pb-2 text-xs text-muted-foreground">{t("retentionSaved")}</p>}
      </div>
      {error && <p id="web-form-retention-error" role="alert" className="text-xs text-destructive">{t(error)}</p>}
    </form>
  );
}
