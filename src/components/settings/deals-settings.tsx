"use client";

import { useState } from "react";
import { toast } from "sonner";

import { createClient } from "@/lib/data/client";
import { useAuth } from "@/hooks/use-auth";
import { CURRENCIES } from "@/lib/currency";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTranslations } from "next-intl";
import { useSettingsDraft } from "./settings-draft";
import { SettingsRow } from "./settings-row";

function currencyLabel(code: string): string {
  const c = CURRENCIES.find((x) => x.code === code);
  return c ? `${c.code} — ${c.label}` : code;
}

/**
 * Settings › General, the default currency row, saved with the page's Save bar.
 *
 * One currency per account (issue #218): the chosen code seeds new
 * deals and formats every aggregated total. Existing deals keep their
 * own saved currency. Writes go straight to `accounts.default_currency`;
 * the `accounts_update` RLS policy (017) already restricts that to
 * admins+, so non-admins see a disabled, read-only control.
 */
export function CurrencyRow() {
  const db = createClient();
  const {
    accountId,
    defaultCurrency,
    canEditSettings,
    profileLoading,
    refreshProfile,
  } = useAuth();

  // Only a choice that is not saved yet; without one the row follows the account's currency.
  const [picked, setPicked] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const t = useTranslations("Settings.deals");
  const selected = picked ?? defaultCurrency;

  async function save() {
    if (!accountId || !picked) return;
    setSaving(true);
    const { error } = await db
      .from("accounts")
      .update({ default_currency: picked })
      .eq("id", accountId);
    if (error) {
      toast.error(t("saveFailed"));
      setSaving(false);
      return;
    }
    // Pull the new value back into the auth context so the deal form
    // and every total pick it up without a full reload.
    await refreshProfile();
    setPicked(null);
    setSaving(false);
    toast.success(t("saveSuccess"));
  }

  useSettingsDraft("workspace:currency", { dirty: selected !== defaultCurrency, saving, save, discard: () => setPicked(null) });

  return (
    <div id="currency" className="scroll-mt-20" data-support-area="settings.deals">
      <SettingsRow
        label={t("defaultCurrency")}
        htmlFor="deals-currency"
        hint={<span id="deals-currency-hint">{canEditSettings ? t("defaultCurrencyDesc") : `${t("defaultCurrencyDesc")} ${t("adminOnlyHint")}`}</span>}
      >
        <Select
          value={selected}
          onValueChange={(v) => { if (v) setPicked(String(v)); }}
          disabled={!canEditSettings || profileLoading || saving}
        >
          <SelectTrigger id="deals-currency" aria-describedby="deals-currency-hint" className="min-h-11 w-full sm:min-h-9">
            <SelectValue>{(v: string) => currencyLabel(v)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {CURRENCIES.map((c) => (
              <SelectItem key={c.code} value={c.code}>
                {c.code} — {c.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
    </div>
  );
}
