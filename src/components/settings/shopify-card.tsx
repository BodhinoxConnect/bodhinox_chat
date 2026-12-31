"use client";

/**
 * Settings → Shopify: connect a store (OAuth install by its myshopify domain),
 * see its status, choose whether marketing goes only to subscribed customers,
 * and set one WhatsApp or SMS template message per store event (order placed, paid,
 * fulfilled, cancelled, abandoned checkout) with a delay and variable mapping.
 * Members see everything read-only; admins edit. The token never reaches here.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Loader2, Unplug } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";

import { AreaLink } from "@/components/auth/area-link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/hooks/use-auth";
import { authFetch } from "@/lib/auth/client";
import { storeOrderTriggersOn } from "@/lib/commerce/store-order";
import { CommerceFollowupsEditor } from "./commerce-followups-editor";
import { smsCampaignsUiEnabled } from "@/lib/sms/config";
import { fallbackProblem, fallbackRefusalOf, FallbackRuleForm, type FallbackRefusal } from "@/components/sms/fallback-rule";
import { fallbackPart, PARENT_KINDS, shownFallback, type EditedFallback } from "@/components/sms/parent-backup";
import { countsAsMarketing, sendFallbackUiEnabled, type SavedFallback } from "@/lib/fallback/flag";
import { RuleChannel, SmsRuleFields } from "./sms/sms-rule-fields";
import { NumberSelect } from "./numbers/number-select";
import { useWhatsAppNumbers } from "./numbers/use-whatsapp-numbers";
import { GroupedListRow } from "@/components/ui/grouped-list";
import { SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from "./settings-row";
import { InlineError } from "@/components/ui/inline-error";
import { PageLoading } from "@/components/ui/page-loading";

const EVENTS = ["order_created", "order_paid", "order_fulfilled", "order_cancelled", "checkout_abandoned"] as const;
type EventName = (typeof EVENTS)[number];
const OUTCOMES = new Set([
  "connected", "webhooks_failed", "signed_out", "forbidden", "invalid_hmac", "invalid_shop", "invalid_state", "expired",
  "exchange_failed", "missing_scopes", "connected_elsewhere", "save_failed", "cancel_not_allowed",
]);
const ERRORS = new Set([
  "not_configured", "invalid_shop", "invalid_request", "invalid_rule", "not_connected", "shopify_unreachable",
  "template_not_found", "template_not_on_number", "number_not_found",
  "sms_off", "sms_template_invalid", "sms_variables_invalid", "sms_stop_link_host",
]);

interface StoreDto {
  shop_domain: string;
  scopes: string;
  installed_at: string;
  uninstalled_at: string | null;
  marketing_opt_in_only: boolean;
  reconnect_required: boolean;
  /** Whether Shopify lets us cancel this store's orders; absent while that is off. */
  cancel_allowed?: boolean;
}
interface RuleDto {
  event: EventName;
  enabled: boolean;
  template_name: string;
  template_language: string | null;
  whatsapp_config_id: string | null;
  delay_minutes: number;
  variable_map: Record<string, string>;
  /** null: by WhatsApp; "": by SMS, no template chosen yet. */
  sms_template_id: string | null;
  /** The backup SMS (v2.3-d). */
  fallback?: SavedFallback | null;
}
interface TemplateDto {
  name: string;
  language: string | null;
  category: string;
  waba_id: string | null;
  variable_count: number;
}
interface State {
  configured: boolean;
  store: StoreDto | null;
  rules: RuleDto[];
  templates: TemplateDto[];
  fields: string[];
  /** Backlog 329 a: the events a live flow answers too. */
  flow_events?: string[];
}

const templateKey = (t: { name: string; language: string | null }) => `${t.name}::${t.language ?? ""}`;
const templateLabel = (t: { name: string; language: string | null }) => (t.language ? `${t.name} (${t.language})` : t.name);
/** The menu value standing for an empty choice. */
const NONE = "__none__";
const emptyRule = (event: EventName): RuleDto => ({
  event, enabled: false, template_name: "", template_language: null, whatsapp_config_id: null,
  delay_minutes: event === "checkout_abandoned" ? 60 : 0, variable_map: {}, sms_template_id: null,
});

export function ShopifyCard() {
  const t = useTranslations("Settings.shopify");
  const confirm = useConfirm();
  const { formatWith } = useWorkspaceTime();
  const { canEditSettings: canEdit } = useAuth();
  const searchParams = useSearchParams();
  const [state, setState] = useState<State | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [shop, setShop] = useState("");
  const [busy, setBusy] = useState(false);

  const errorText = useCallback((code: unknown) =>
    typeof code === "string" && ERRORS.has(code) ? t(`errors.${code}`) : t("errors.generic"), [t]);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const res = await authFetch("/api/integrations/shopify", { cache: "no-store" });
      if (!res.ok) throw new Error();
      setState(await res.json());
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // The OAuth callback lands here with ?shopify=<outcome>.
  const outcome = searchParams.get("shopify");
  const appLeft = searchParams.get("app_left") === "1";
  useEffect(() => {
    if (!outcome || !OUTCOMES.has(outcome)) return;
    if (outcome === "connected") toast.success(t("outcomes.connected"));
    else if (outcome === "webhooks_failed" || outcome === "cancel_not_allowed") toast.warning(t(`outcomes.${outcome}`));
    else toast.error(t(`outcomes.${outcome}`));
    if (appLeft) toast.warning(t("appLeft"));
  }, [outcome, appLeft, t]);

  const connect = async (domain: string, allowCancel = false) => {
    setBusy(true);
    try {
      const res = await authFetch("/api/integrations/shopify/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shop: domain, ...(allowCancel && { allow_cancel: true }) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || typeof json.url !== "string") throw new Error(errorText(json.error));
      window.location.assign(json.url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("errors.generic"));
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!(await confirm({ title: t("disconnectConfirm"), confirmLabel: t("disconnect"), destructive: true }))) return;
    setBusy(true);
    try {
      const res = await authFetch("/api/integrations/shopify", { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorText(json.error));
      toast.success(t("disconnected"));
      if (json.app_left === true) toast.warning(t("appLeft"));
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("errors.generic"));
    } finally {
      setBusy(false);
    }
  };

  const setOptIn = async (value: boolean) => {
    setBusy(true);
    try {
      const res = await authFetch("/api/integrations/shopify", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ marketing_opt_in_only: value }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorText(json.error));
      setState((s) => (s ? { ...s, store: json.store } : s));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("errors.generic"));
    } finally {
      setBusy(false);
    }
  };

  const store = state?.store ?? null;
  const installed = !!store && !store.uninstalled_at;
  const reconnect = installed && store.reconnect_required;

  return (
    <div className="space-y-6">
      <SettingsGroup
        actionAt="row"
        footer={t("description")}
        action={state?.configured && (!installed || reconnect) && canEdit ? (
          <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void connect(reconnect ? store.shop_domain : shop)}
            disabled={busy || !(reconnect || shop.trim())}>
            {busy && <Loader2 className="size-3.5 animate-spin" />} {t(reconnect ? "reconnect" : "connect")}
          </Button>
        ) : undefined}
        more={[{ label: t("disconnect"), icon: Unplug, destructive: true, disabled: busy, hidden: !canEdit || !installed, onSelect: () => void disconnect() }]}
      >
        {!state && !loadFailed && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
        {loadFailed && <SettingsBlock><InlineError message={t("loadFailed")} onRetry={() => void load()} /></SettingsBlock>}
        {state && !state.configured && <SettingsBlock><p className="text-sm text-muted-foreground">{t("notConfigured")}</p></SettingsBlock>}
        {state?.configured && (
          <>
            {installed ? (
              <GroupedListRow
                title={store.shop_domain}
                subtitle={t("connectedOn", { date: formatWith(store.installed_at, { dateStyle: "medium" }) })}
                trailing={<Badge variant={reconnect ? "destructive" : "secondary"}>{t(reconnect ? "statusNotConnected" : "statusConnected")}</Badge>}
              />
            ) : (
              <GroupedListRow
                title={store ? store.shop_domain : t("statusNotConnected")}
                trailing={<Badge variant="outline">{store ? t("statusUninstalled") : t("statusNotConnected")}</Badge>}
              />
            )}
            {reconnect && <SettingsBlock><p role="alert" className="text-sm text-foreground">{t("reconnectHelp")}</p></SettingsBlock>}
            {!installed && canEdit && (
              <SettingsRow label={t("domainLabel")} htmlFor="shopify-domain">
                <Input id="shopify-domain" value={shop} onChange={(e) => setShop(e.target.value)} placeholder={t("domainPlaceholder")}
                  maxLength={255} autoComplete="off" />
              </SettingsRow>
            )}
            {installed && (
              <SettingsSwitchRow
                title={t("optInOnly")}
                description={t("optInOnlyHelp")}
                control={<Switch checked={store.marketing_opt_in_only} onCheckedChange={(v: boolean) => void setOptIn(v)} disabled={!canEdit || busy} aria-label={t("optInOnly")} />}
              />
            )}
            {installed && !reconnect && store.cancel_allowed !== undefined && (
              <SettingsSwitchRow
                title={t("cancelTitle")}
                description={t("cancelHelp")}
                control={store.cancel_allowed ? <Badge variant="secondary">{t("cancelAllowed")}</Badge> : canEdit ? (
                  <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => void connect(store.shop_domain, true)}>
                    {t("cancelAllow")}
                  </Button>
                ) : null}
              />
            )}
            {installed && storeOrderTriggersOn() && (
              <SettingsBlock>
                <p className="text-xs text-muted-foreground">
                  {t("ordersSaved")} <AreaLink hide href="/commerce/orders" className="text-primary hover:underline">{t("ordersLink")}</AreaLink>
                </p>
              </SettingsBlock>
            )}
          </>
        )}
      </SettingsGroup>
      {state?.configured && store && (
        <section className="space-y-4" aria-label={t("rulesTitle")}>
          <div className="px-4">
            <h3 className="text-foreground text-sm font-semibold">{t("rulesTitle")}</h3>
            <p className="text-muted-foreground text-xs">{t("rulesHelp")}</p>
          </div>
          {EVENTS.map((event) => (
            <RuleEditor
              key={event}
              initial={state.rules.find((r) => r.event === event) ?? emptyRule(event)}
              templates={state.templates}
              fields={state.fields}
              flowAlsoOn={state.flow_events?.includes(event) ?? false}
              canEdit={canEdit && installed}
              errorText={errorText}
              onSaved={(rule) => setState((s) => s && { ...s, rules: [...s.rules.filter((r) => r.event !== rule.event), rule] })}
            />
          ))}
          <CommerceFollowupsEditor key={String(state.rules.some((r) => r.event === "checkout_abandoned"))} source="shopify" fields={state.fields} fieldLabel={(f) => t(`fields.${f}`)} />
        </section>
      )}
    </div>
  );
}

function RuleEditor({ initial, templates, fields, flowAlsoOn, canEdit, errorText, onSaved }: {
  initial: RuleDto;
  templates: TemplateDto[];
  fields: string[];
  flowAlsoOn: boolean;
  canEdit: boolean;
  errorText: (code: unknown) => string;
  onSaved: (rule: RuleDto) => void;
}) {
  const t = useTranslations("Settings.shopify");
  const { numbers } = useWhatsAppNumbers();
  const [rule, setRule] = useState<RuleDto>(initial);
  const [saving, setSaving] = useState(false);
  // The backup SMS as edited; undefined while it is as saved.
  const [backup, setBackup] = useState<EditedFallback>(undefined);
  const [refusal, setRefusal] = useState<FallbackRefusal | null>(null);
  const id = `shopify-rule-${rule.event}`;

  // Templates on the chosen number's WhatsApp Business account (all when no number is chosen).
  const wabaId = numbers.find((n) => n.id === rule.whatsapp_config_id)?.waba_id ?? null;
  const options = useMemo(() => templates.filter((tpl) => !wabaId || !tpl.waba_id || tpl.waba_id === wabaId), [templates, wabaId]);
  const templateOf = (r: RuleDto) => templates.find((tpl) => tpl.name === r.template_name && (tpl.language ?? null) === (r.template_language ?? null))
    ?? templates.find((tpl) => tpl.name === r.template_name);
  const selected = templateOf(rule);
  // As the server decides it for the backup SMS (ruleBackupIsMarketing).
  const marketing = (r: RuleDto) => r.event === "checkout_abandoned" || countsAsMarketing(templateOf(r)?.category);
  const bySms = rule.sms_template_id !== null;
  const variableCount = bySms ? 20 : selected?.variable_count ?? 0;
  const ready = bySms ? !!rule.sms_template_id : !!rule.template_name;

  const save = async () => {
    const problem = bySms ? null : fallbackProblem(backup ?? null);
    if (problem) return setRefusal(problem);
    setSaving(true);
    try {
      const map = Object.fromEntries(Object.entries(rule.variable_map).filter(([k, v]) => Number(k) <= variableCount && v));
      const res = await authFetch("/api/integrations/shopify/rules", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        // The backup is left out while nobody changed it: the stored one stays.
        body: JSON.stringify({ ...rule, variable_map: map, fallback: undefined, ...(bySms ? {} : fallbackPart(backup, initial.fallback, marketing(rule) && !marketing(initial))) }),
      });
      const json = await res.json().catch(() => ({}));
      const refused = res.ok ? null : fallbackRefusalOf(json);
      if (refused) return setRefusal(refused);
      if (!res.ok) throw new Error(errorText(json.error));
      setRule(json.rule);
      setBackup(undefined);
      onSaved(json.rule);
      toast.success(t("ruleSaved"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("errors.generic"));
    } finally {
      setSaving(false);
    }
  };

  const disabled = !canEdit || saving;
  const eventName = t(`events.${rule.event}`);
  return (
    <SettingsGroup
      actionAt="row"
      title={<span className="inline-flex items-center gap-2">{eventName}{rule.event === "checkout_abandoned" && <Badge variant="outline" className="normal-case">{t("marketingBadge")}</Badge>}</span>}
      action={canEdit ? (
        <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={save} disabled={saving || !ready}>
          {saving && <Loader2 className="size-3.5 animate-spin" />} {t("saveRule")}
        </Button>
      ) : undefined}
    >
      <SettingsSwitchRow
        title={t("sendThisMessage")}
        control={<Switch checked={rule.enabled} onCheckedChange={(v: boolean) => setRule({ ...rule, enabled: v })} disabled={disabled || !ready}
          aria-label={t("enableEvent", { event: eventName })} />}
      />
      {flowAlsoOn && rule.enabled && (
        <SettingsBlock>
          <p role="status" className="rounded-md bg-amber-500/10 px-2 py-1.5 text-xs text-amber-800 dark:text-amber-300">{t("flowAlsoOn")}</p>
        </SettingsBlock>
      )}
      {(smsCampaignsUiEnabled() || bySms) && (
        <SettingsBlock>
          <RuleChannel value={bySms ? "sms" : "whatsapp"} disabled={disabled} onChange={(channel) => {
            const same = (initial.sms_template_id !== null) === (channel === "sms");
            const { template_name, template_language, sms_template_id, variable_map } = initial;
            setRule(same ? { ...rule, template_name, template_language, sms_template_id, variable_map }
              : { ...rule, enabled: false, template_name: "", template_language: null, sms_template_id: channel === "sms" ? "" : null, variable_map: {} });
          }} />
        </SettingsBlock>
      )}
      {bySms && (
        <SettingsBlock>
          <SmsRuleFields id={id} fields={fields} fieldLabel={(f) => t(`fields.${f}`)} disabled={disabled} reminders={rule.event === "checkout_abandoned"}
            value={{ smsTemplateId: rule.sms_template_id, variableMap: rule.variable_map }}
            onChange={(next) => setRule({ ...rule, sms_template_id: next.smsTemplateId, variable_map: next.variableMap })} />
        </SettingsBlock>
      )}
      {!bySms && <><SettingsRow label={t("number")} htmlFor={`${id}-number`}>
        <NumberSelect id={`${id}-number`} numbers={numbers} value={rule.whatsapp_config_id} disabled={disabled}
          onChange={(v) => setRule({ ...rule, whatsapp_config_id: v })} emptyLabel={t("defaultNumber")} />
      </SettingsRow>
      <SettingsRow label={t("template")} htmlFor={`${id}-template`}>
        <Select disabled={disabled}
          value={selected ? templateKey(selected) : NONE}
          onValueChange={(v) => {
            const tpl = templates.find((x) => templateKey(x) === v);
            setRule({ ...rule, template_name: tpl?.name ?? "", template_language: tpl?.language ?? null, enabled: tpl ? rule.enabled : false });
          }}>
          <SelectTrigger id={`${id}-template`} className="min-h-11 w-full bg-card sm:min-h-9">
            <SelectValue>{(v: string) => {
              const tpl = templates.find((x) => templateKey(x) === v);
              return tpl ? templateLabel(tpl) : t("chooseTemplate");
            }}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>{t("chooseTemplate")}</SelectItem>
            {options.map((tpl) => (
              <SelectItem key={templateKey(tpl)} value={templateKey(tpl)}>{templateLabel(tpl)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow></>}
      <SettingsRow label={t("delay")} htmlFor={`${id}-delay`}>
        <Input id={`${id}-delay`} type="number" min={0} max={10080} step={1} value={rule.delay_minutes} disabled={disabled}
          onChange={(e) => setRule({ ...rule, delay_minutes: Math.min(10080, Math.max(0, Math.trunc(Number(e.target.value) || 0))) })} />
      </SettingsRow>
      {!bySms && variableCount > 0 && Array.from({ length: Math.min(variableCount, 20) }, (_, i) => String(i + 1)).map((n) => (
        <SettingsRow key={n} label={t("variable", { n })} htmlFor={`${id}-var-${n}`}>
          <Select disabled={disabled} value={rule.variable_map[n] || NONE}
            onValueChange={(v) => setRule({ ...rule, variable_map: { ...rule.variable_map, [n]: !v || v === NONE ? "" : String(v) } })}>
            <SelectTrigger id={`${id}-var-${n}`} className="min-h-11 w-full bg-card sm:min-h-9">
              <SelectValue>{(v: string) => (v === NONE ? t("fieldNone") : t(`fields.${v}`))}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>{t("fieldNone")}</SelectItem>
              {fields.map((f) => <SelectItem key={f} value={f}>{t(`fields.${f}`)}</SelectItem>)}
            </SelectContent>
          </Select>
        </SettingsRow>
      ))}
      {!bySms && sendFallbackUiEnabled() && (
        <SettingsBlock>
          <FallbackRuleForm value={shownFallback(backup, initial.fallback)} onChange={(next) => { setBackup(next); setRefusal(null); }} marketing={marketing(rule)}
            kinds={PARENT_KINDS} fields={fields.map((f) => ({ value: f, label: t(`fields.${f}`) }))} refusal={refusal} disabled={disabled} />
        </SettingsBlock>
      )}
    </SettingsGroup>
  );
}
