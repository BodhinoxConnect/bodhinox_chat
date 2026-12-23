"use client";

/**
 * Settings → Payments → WhatsApp Pay (v2.1-a; shown only with the build flag
 * NEXT_PUBLIC_WHATSAPP_PAY_ENABLED). Per connected number: on/off, the payment
 * configuration name the owner created in WhatsApp Manager, goods type and the
 * business name and address every order item carries. Saving with it on checks
 * the name with Meta; "Check again" is the same save. Read-only without
 * edit-settings. No secrets are read or shown here.
 */

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import { useCan } from "@/hooks/use-can";
import { authFetch } from "@/lib/auth/client";
import { SettingsGroup, SettingsLoading, SettingsRow, SettingsSwitchRow } from "./settings-row";

type VerifiedStatus = "unchecked" | "active" | "needs_connecting" | "needs_testing";

interface PayConfig {
  enabled: boolean;
  configuration_name: string;
  goods_type: "digital-goods" | "physical-goods";
  importer_name: string;
  importer_address: { address_line1: string; address_line2?: string; city: string; zone_code: string; postal_code: string };
  verified_status: VerifiedStatus;
}

interface PayNumber {
  whatsapp_config_id: string;
  display_name: string | null;
  display_phone_number: string | null;
  connected: boolean;
  config: PayConfig | null;
}

const ENDPOINT = "/api/payments/whatsapp-pay/configs";

const STATUS_CLASS: Record<VerifiedStatus, string> = {
  active: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  needs_connecting: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  needs_testing: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  unchecked: "bg-muted text-muted-foreground",
};

const blank = (): PayConfig => ({
  enabled: false, configuration_name: "", goods_type: "digital-goods", importer_name: "",
  importer_address: { address_line1: "", address_line2: "", city: "", zone_code: "", postal_code: "" },
  verified_status: "unchecked",
});

function NumberPaySettings({ number, canEdit, onSaved }: { number: PayNumber; canEdit: boolean; onSaved: (config: PayConfig) => void }) {
  const t = useTranslations("Payments.settings.whatsappPay");
  const [form, setForm] = useState<PayConfig>(number.config ?? blank());
  const [saving, setSaving] = useState(false);
  const readOnly = !canEdit || !number.connected;
  const id = (field: string) => `wapay-${number.whatsapp_config_id}-${field}`;
  const setAddress = (field: keyof PayConfig["importer_address"], value: string) =>
    setForm((f) => ({ ...f, importer_address: { ...f.importer_address, [field]: value } }));

  const save = async (next: PayConfig) => {
    setSaving(true);
    try {
      const res = await authFetch(ENDPOINT, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          whatsapp_config_id: number.whatsapp_config_id,
          enabled: next.enabled,
          configuration_name: next.configuration_name.trim(),
          goods_type: next.goods_type,
          importer_name: next.importer_name.trim(),
          importer_address: { ...next.importer_address, country_code: "IN" },
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { config?: PayConfig; error?: string };
      if (!res.ok || !json.config) {
        toast.error(json.error || t("saveFailed"));
        return;
      }
      setForm(json.config);
      onSaved(json.config);
      toast.success(t("saved"));
    } catch {
      toast.error(t("saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const status = form.verified_status;
  return (
    <SettingsGroup
      title={number.display_name || number.display_phone_number || number.whatsapp_config_id}
      footer={number.connected ? undefined : t("numberDisconnected")}
      action={number.config ? <Badge variant="secondary" className={STATUS_CLASS[status]}>{t(`status_${status}`)}</Badge> : undefined}
    >
      <SettingsSwitchRow
        title={t("enabled")}
        control={<Switch checked={form.enabled} disabled={readOnly || saving} aria-label={t("enabled")}
          onCheckedChange={(v: boolean) => setForm((f) => ({ ...f, enabled: v }))} />}
      />
      <SettingsRow label={t("configurationName")} hint={t("configurationHelp")} htmlFor={id("name")}>
        <Input id={id("name")} value={form.configuration_name} maxLength={60} readOnly={readOnly} spellCheck={false}
          onChange={(e) => setForm((f) => ({ ...f, configuration_name: e.target.value }))} />
      </SettingsRow>
      <SettingsRow label={t("goodsType")} hint={form.goods_type === "physical-goods" ? t("goods_physical_hint") : undefined}>
        <OptionSelect value={form.goods_type} disabled={readOnly} aria-label={t("goodsType")}
          onValueChange={(v) => setForm((f) => ({ ...f, goods_type: v as PayConfig["goods_type"] }))}
          options={[{ value: "digital-goods", label: t("goods_digital") }, { value: "physical-goods", label: t("goods_physical") }]} />
      </SettingsRow>
      <SettingsRow label={t("businessName")} htmlFor={id("business")}>
        <Input id={id("business")} value={form.importer_name} maxLength={200} readOnly={readOnly}
          onChange={(e) => setForm((f) => ({ ...f, importer_name: e.target.value }))} />
      </SettingsRow>
      <SettingsRow label={t("addressLine1")} htmlFor={id("line1")}>
        <Input id={id("line1")} value={form.importer_address.address_line1} maxLength={100} readOnly={readOnly}
          onChange={(e) => setAddress("address_line1", e.target.value)} />
      </SettingsRow>
      <SettingsRow label={t("addressLine2")} htmlFor={id("line2")}>
        <Input id={id("line2")} value={form.importer_address.address_line2 ?? ""} maxLength={100} readOnly={readOnly}
          onChange={(e) => setAddress("address_line2", e.target.value)} />
      </SettingsRow>
      <SettingsRow label={t("city")} htmlFor={id("city")}>
        <Input id={id("city")} value={form.importer_address.city} maxLength={60} readOnly={readOnly}
          onChange={(e) => setAddress("city", e.target.value)} />
      </SettingsRow>
      <SettingsRow label={t("state")} htmlFor={id("state")}>
        <Input id={id("state")} value={form.importer_address.zone_code} maxLength={3} readOnly={readOnly} placeholder="KA"
          onChange={(e) => setAddress("zone_code", e.target.value.toUpperCase().replace(/[^A-Z]/g, ""))} />
      </SettingsRow>
      <SettingsRow label={t("postalCode")} htmlFor={id("postal")}>
        <Input id={id("postal")} value={form.importer_address.postal_code} maxLength={6} inputMode="numeric" readOnly={readOnly}
          onChange={(e) => setAddress("postal_code", e.target.value.replace(/[^0-9]/g, ""))} />
      </SettingsRow>
      {!readOnly && (
        <div className="flex justify-end gap-2 px-4 py-3">
          {number.config?.enabled && (
            <Button variant="outline" size="sm" disabled={saving} onClick={() => void save(form)}>{t("checkAgain")}</Button>
          )}
          <Button size="sm" disabled={saving} onClick={() => void save(form)}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {t("save")}
          </Button>
        </div>
      )}
    </SettingsGroup>
  );
}

export function WhatsAppPayCard() {
  const t = useTranslations("Payments.settings.whatsappPay");
  const canEdit = useCan("edit-settings");
  const tPayments = useTranslations("Payments.settings");
  const [data, setData] = useState<{ razorpay_connected: boolean; numbers: PayNumber[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let live = true;
    authFetch(ENDPOINT, { cache: "no-store" })
      .then((r) => { if (!r.ok) throw new Error(); return r.json(); })
      .then((json) => { if (live) setData(json); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [retry]);

  if (failed) return <InlineError message={tPayments("loadFailed")} onRetry={() => { setFailed(false); setRetry((n) => n + 1); }} />;
  if (!data) return <SettingsLoading />;
  return (
    <div className="space-y-6" data-testid="whatsapp-pay-card">
      <div className="px-1">
        <p className="text-muted-foreground text-[13px]">{t("intro")}</p>
        {!data.razorpay_connected && <p className="pt-1 text-[13px] text-amber-700 dark:text-amber-400">{t("razorpayNeeded")}</p>}
      </div>
      {data.numbers.map((n) => (
        <NumberPaySettings key={n.whatsapp_config_id} number={n} canEdit={canEdit}
          onSaved={(config) => setData((d) => d && { ...d, numbers: d.numbers.map((x) => x.whatsapp_config_id === n.whatsapp_config_id ? { ...x, config } : x) })} />
      ))}
    </div>
  );
}
