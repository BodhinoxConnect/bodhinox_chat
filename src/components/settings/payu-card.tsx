"use client";

/**
 * Settings → Payments: connect PayU as a second payment-link provider (v1.5-h, behind PAYU_ENABLED; renders
 * nothing while the server says it is off). Admins paste the merchant key, salt, OAuth client id and secret
 * and the MID; the server checks the OAuth client with PayU before saving them encrypted. The browser never
 * gets a secret back. The webhook URL is shown for the PayU dashboard, and admins choose which provider new
 * links go to.
 */

import { useEffect, useState } from "react";
import { Check, Copy, Loader2, Unplug } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCan } from "@/hooks/use-can";
import { authFetch } from "@/lib/auth/client";
import { SettingsGroup, SettingsLoading, SettingsRow, SettingsSwitchRow } from "./settings-row";

export interface PayuStatus {
  enabled: true;
  connected: boolean;
  mode: "test" | "live" | null;
  merchant_key: string | null;
  merchant_id: string | null;
  connected_at: string | null;
  is_default: boolean;
  default_provider: "razorpay" | "payu" | null;
  razorpay_connected: boolean;
  webhook_url: string;
}

export const PAYU_ENDPOINT = "/api/payments/payu/settings";
const DEFAULT_ENDPOINT = "/api/payments/providers/default";

export function PayuCard() {
  const t = useTranslations("Payments.settings");
  const tp = useTranslations("Payments.settings.payu");
  const confirm = useConfirm();
  const canEdit = useCan("edit-settings");
  const [status, setStatus] = useState<PayuStatus | null>(null);
  const [load, setLoad] = useState<"loading" | "off" | "failed" | "ready">("loading");
  const [retry, setRetry] = useState(0);
  const [form, setForm] = useState({ merchantKey: "", salt: "", clientId: "", clientSecret: "", merchantId: "" });
  const [mode, setMode] = useState<"test" | "live">("test");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    authFetch(PAYU_ENDPOINT, { cache: "no-store" })
      .then((r) => { if (!r.ok) throw new Error(); return r.json(); })
      .then((json: PayuStatus | { enabled: false }) => {
        if (!live) return;
        if (!json.enabled) { setLoad("off"); return; }
        setStatus(json);
        setLoad("ready");
        if (json.mode) setMode(json.mode);
      })
      .catch(() => { if (live) setLoad("failed"); });
    return () => { live = false; };
  }, [retry]);

  if (load === "loading") return <SettingsLoading />;
  if (load === "failed") return <InlineError message={t("loadFailed")} onRetry={() => { setLoad("loading"); setRetry((n) => n + 1); }} />;
  if (!status) return null;

  const field = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const save = async () => {
    setSaving(true);
    try {
      const res = await authFetch(PAYU_ENDPOINT, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          merchant_key: form.merchantKey.trim(), salt: form.salt, client_id: form.clientId.trim(), client_secret: form.clientSecret,
          merchant_id: form.merchantId.trim(), mode,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : tp("saveFailed"));
      setStatus(json as PayuStatus);
      setForm((f) => ({ ...f, salt: "", clientSecret: "" }));
      toast.success(tp("saved"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : tp("saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const disconnect = async () => {
    if (!(await confirm({ title: tp("disconnectConfirm"), confirmLabel: tp("disconnect"), destructive: true }))) return;
    setRemoving(true);
    try {
      const res = await authFetch(PAYU_ENDPOINT, { method: "DELETE" });
      if (!res.ok) throw new Error();
      setStatus((s) => (s ? { ...s, connected: false, mode: null, merchant_key: null, merchant_id: null, connected_at: null, is_default: false,
        default_provider: s.razorpay_connected ? "razorpay" : null } : s));
      toast.success(tp("disconnected"));
    } catch {
      toast.error(t("disconnectFailed"));
    } finally {
      setRemoving(false);
    }
  };

  const chooseDefault = async (provider: "razorpay" | "payu") => {
    setSwitching(true);
    try {
      const res = await authFetch(DEFAULT_ENDPOINT, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : tp("saveFailed"));
      setStatus((s) => (s ? { ...s, is_default: provider === "payu", default_provider: provider } : s));
      toast.success(tp("defaultSaved"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : tp("saveFailed"));
    } finally {
      setSwitching(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(status.webhook_url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error(t("copyFailed"));
    }
  };

  const ready = canEdit && !saving && form.merchantKey.trim() && form.salt && form.clientId.trim() && form.clientSecret && form.merchantId.trim();
  const isDefault = status.connected && status.default_provider === "payu";

  return (
    <div>
      <SettingsGroup
        title={status.connected &&
          <span className="inline-flex items-center gap-2">
            {(
              <Badge variant={status.mode === "live" ? "default" : "secondary"} className="normal-case">{status.mode === "live" ? t("live") : t("test")}</Badge>
            )}
            {isDefault && <Badge variant="outline" className="normal-case">{tp("defaultBadge")}</Badge>}
          </span>
        }
        actionAt="row"
        footer={<>{tp("description")} {canEdit ? tp("keysHelp") : tp("adminOnly")}</>}
        action={canEdit ? (
          <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void save()} disabled={!ready}>
            {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {status.connected ? tp("replace") : tp("connect")}
          </Button>
        ) : undefined}
        more={[
          { label: tp("disconnect"), icon: Unplug, destructive: true, disabled: removing, hidden: !canEdit || !status.connected, onSelect: () => void disconnect() },
        ]}
      >
        <SettingsSwitchRow
          title={t("statusRow")}
          description={status.connected ? t("connectedAs", { keyId: status.merchant_key ?? "" }) : t("notConnected")}
          control={removing || switching ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            : canEdit && status.connected && !isDefault ? (
              <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void chooseDefault("payu")}>{tp("useForLinks")}</Button>
            ) : canEdit && isDefault && status.razorpay_connected ? (
              <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void chooseDefault("razorpay")}>{tp("useRazorpay")}</Button>
            ) : null}
        />
        <SettingsRow label={tp("webhookUrl")} htmlFor="payu-webhook-url" hint={tp("webhookHelp")}>
          <div className="flex gap-2">
            <Input id="payu-webhook-url" readOnly value={status.webhook_url} className="bg-muted font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
            <Button type="button" variant="outline" size="icon" className="size-11 shrink-0 sm:size-9" onClick={() => void copy()} aria-label={t("copy")}>
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            </Button>
          </div>
        </SettingsRow>

        {canEdit && (
          <>
            <SettingsRow label={tp("merchantKey")} htmlFor="payu-merchant-key">
              <Input id="payu-merchant-key" value={form.merchantKey} autoComplete="off" spellCheck={false} maxLength={50}
                placeholder={status.merchant_key ?? undefined} onChange={field("merchantKey")} className="font-mono" />
            </SettingsRow>
            <SettingsRow label={tp("salt")} htmlFor="payu-salt">
              <Input id="payu-salt" type="password" value={form.salt} autoComplete="new-password" maxLength={200} onChange={field("salt")} />
            </SettingsRow>
            <SettingsRow label={tp("merchantId")} htmlFor="payu-merchant-id">
              <Input id="payu-merchant-id" value={form.merchantId} inputMode="numeric" autoComplete="off" maxLength={20}
                placeholder={status.merchant_id ?? undefined} onChange={field("merchantId")} className="font-mono" />
            </SettingsRow>
            <SettingsRow label={tp("clientId")} htmlFor="payu-client-id">
              <Input id="payu-client-id" value={form.clientId} autoComplete="off" spellCheck={false} maxLength={200} onChange={field("clientId")} className="font-mono" />
            </SettingsRow>
            <SettingsRow label={tp("clientSecret")} htmlFor="payu-client-secret">
              <Input id="payu-client-secret" type="password" value={form.clientSecret} autoComplete="new-password" maxLength={200} onChange={field("clientSecret")} />
            </SettingsRow>
            <SettingsRow label={tp("mode")} htmlFor="payu-mode">
              <Select value={mode} onValueChange={(v) => setMode(v === "live" ? "live" : "test")}>
                <SelectTrigger id="payu-mode" className="w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="test">{tp("modeTest")}</SelectItem>
                  <SelectItem value="live">{tp("modeLive")}</SelectItem>
                </SelectContent>
              </Select>
            </SettingsRow>
          </>
        )}
      </SettingsGroup>
    </div>
  );
}
