"use client";

/**
 * Store settings -> Discounts and pricing: coupons and automatic discounts (store plan Phase 3, applied by the server at checkout
 * with no code). Each is created or edited in its own draft and saved by itself. Admins edit; agents read (the APIs and RLS
 * enforce the same rule).
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { formatMoney } from "@/lib/format/money";
import { isoToZonedInput, zonedInputToIso } from "@/lib/time/workspace-time";
import { useCardLoad } from "./card-load";
import { useReportDirty } from "./section-dirty";
import { Field, bpsToPercent, minorText, percentToBps, toMinor, useErrorText } from "./settings-fields";
import { storeApi, type AutoDiscountView, type CouponView } from "./settings-api";
import { OptionSelect } from "@/components/ui/option-select";
import { Checkbox } from "@/components/ui/checkbox";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { DatePicker } from "@/components/ui/date-picker";

/**
 * The Discounts page opens one form on its own: `item` is the saved rule (null for a new one) and `copy` starts a new one
 * from it. `onClose(true)` means it saved.
 */
export type RuleEditor<V> = { item: V | null; copy: boolean; onClose: (saved: boolean) => void };

type CouponDraft = { id: string | null; active: boolean; code: string; kind: "percent" | "fixed"; value: string; min: string; maxDiscount: string; startsAt: string; endsAt: string;
  maxRedemptions: string; perContact: string };
const blankCoupon: CouponDraft = { id: null, active: true, code: "", kind: "percent", value: "", min: "", maxDiscount: "", startsAt: "", endsAt: "", maxRedemptions: "", perContact: "" };
const optInt = (v: string) => (v.trim() ? Number(v) : null);

export function Coupons({ currency, canEdit, editor }: { currency: string; canEdit: boolean; editor?: RuleEditor<CouponView> }) {
  const t = useTranslations("Commerce.settings");
  // Start and end times are typed in the workspace time zone and stored as UTC instants.
  const { timeZone, zoneShort } = useWorkspaceTime();
  const errorText = useErrorText();
  const [coupons, setCoupons] = useState<CouponView[]>([]);
  const [draft, setDraft] = useState<CouponDraft | null>(() => {
    if (!editor) return null;
    const c = editor.item;
    if (!c) return blankCoupon;
    // A code, its kind and value never change once made; a copy needs its own code.
    return {
      id: editor.copy ? null : c.id, active: editor.copy ? true : c.active, code: editor.copy ? "" : c.code, kind: c.kind,
      value: c.kind === "percent" ? bpsToPercent(c.value) : minorText(c.value, currency),
      min: c.min_subtotal_minor ? minorText(c.min_subtotal_minor, currency) : "", maxDiscount: minorText(c.max_discount_minor, currency),
      startsAt: isoToZonedInput(c.starts_at, timeZone), endsAt: isoToZonedInput(c.ends_at, timeZone),
      maxRedemptions: c.max_redemptions === null ? "" : String(c.max_redemptions),
      perContact: c.per_contact_limit === null ? "" : String(c.per_contact_limit),
    };
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { failed, load: reload } = useCardLoad(useCallback(async () => {
    const r = await storeApi.coupons();
    if (r.ok) setCoupons(r.value);
    return r.ok ? { ok: true, status: 200 } : r;
  }, []));
  useReportDirty("coupon", draft !== null);

  const limits = (c: CouponView) => ({
    min_subtotal_minor: c.min_subtotal_minor, max_discount_minor: c.max_discount_minor, starts_at: c.starts_at, ends_at: c.ends_at,
    max_redemptions: c.max_redemptions, per_contact_limit: c.per_contact_limit,
  });

  async function create() {
    if (!draft) return;
    const value = draft.kind === "percent" ? percentToBps(draft.value) : toMinor(draft.value, currency);
    const input = {
      code: draft.code.trim().toUpperCase(), kind: draft.kind, value, min_subtotal_minor: toMinor(draft.min, currency) ?? 0,
      max_discount_minor: toMinor(draft.maxDiscount, currency),
      starts_at: zonedInputToIso(draft.startsAt, timeZone), ends_at: zonedInputToIso(draft.endsAt, timeZone),
      max_redemptions: optInt(draft.maxRedemptions), per_contact_limit: optInt(draft.perContact), active: draft.active,
    };
    if ([value, input.min_subtotal_minor, input.max_discount_minor].some((v) => v === null ? false : Number.isNaN(v)) || value === null
      || input.starts_at === undefined || input.ends_at === undefined)
      return setError(t("errors.invalid"));
    setBusy(true);
    setError(null);
    try {
      const r = draft.id ? await storeApi.updateCoupon(draft.id, input) : await storeApi.createCoupon(input);
      if (!r.ok) return setError(errorText(r));
      if (editor) return editor.onClose(true);
      setDraft(null);
      await reload();
    } finally {
      setBusy(false);
    }
  }

  async function toggle(c: CouponView) {
    const r = await storeApi.updateCoupon(c.id, { ...limits(c), active: !c.active });
    if (!r.ok) toast.error(errorText(r));
    await reload();
  }

  const describe = (c: CouponView) => (c.kind === "percent" ? `${c.value / 100}%` : formatMoney(c.value, currency, { locale: "en" }));
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("couponsTitle")}</CardTitle>
        <CardDescription>{t("couponsHelp")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!editor && coupons.length === 0 && (failed ? <InlineError onRetry={() => void reload()} className="py-4" />
          : <p className="text-sm text-muted-foreground">{t("noCoupons")}</p>)}
        <ul className="divide-y text-sm">
          {!editor && coupons.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span>
                <span className="font-mono font-medium">{c.code}</span> · {describe(c)} ·{" "}
                {t("redeemed", { count: c.redemptions, max: c.max_redemptions ?? "∞" })}
              </span>
              <label className="flex items-center gap-2">
                <Switch checked={c.active} disabled={!canEdit} onCheckedChange={() => toggle(c)} aria-label={t("active")} /> {t("active")}
              </label>
            </li>
          ))}
        </ul>
        {canEdit && !draft && <Button variant="outline" size="sm" onClick={() => setDraft(blankCoupon)}><Plus className="size-4" aria-hidden /> {t("addCoupon")}</Button>}
        {draft && (
          <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2">
            <Field id="cp-code" label={t("couponCode")}><Input id="cp-code" maxLength={32} value={draft.code} disabled={draft.id !== null} onChange={(e) => setDraft({ ...draft, code: e.target.value.toUpperCase() })} /></Field>
            <Field id="cp-kind" label={t("couponKind")}>
              <SegmentedControl
                aria-label={t("couponKind")}
                value={draft.kind}
                onValueChange={(v) => setDraft({ ...draft, kind: v as "percent" | "fixed" })}
                options={[
                  { value: "percent", label: t("kindPercent"), disabled: draft.id !== null },
                  { value: "fixed", label: t("kindFixed", { currency }), disabled: draft.id !== null },
                ]}
              />
            </Field>
            <Field id="cp-value" label={t("couponValue")}><Input id="cp-value" inputMode="decimal" value={draft.value} disabled={draft.id !== null} onChange={(e) => setDraft({ ...draft, value: e.target.value })} /></Field>
            <Field id="cp-min" label={t("minSubtotal", { currency })}><Input id="cp-min" inputMode="decimal" value={draft.min} onChange={(e) => setDraft({ ...draft, min: e.target.value })} /></Field>
            <Field id="cp-maxd" label={t("maxDiscount", { currency })}><Input id="cp-maxd" inputMode="decimal" value={draft.maxDiscount} onChange={(e) => setDraft({ ...draft, maxDiscount: e.target.value })} /></Field>
            <Field id="cp-maxr" label={t("maxRedemptions")}><Input id="cp-maxr" type="number" min={1} value={draft.maxRedemptions} onChange={(e) => setDraft({ ...draft, maxRedemptions: e.target.value })} /></Field>
            <Field id="cp-per" label={t("perContactLimit")}><Input id="cp-per" type="number" min={1} value={draft.perContact} onChange={(e) => setDraft({ ...draft, perContact: e.target.value })} /></Field>
            <Field id="cp-start" label={`${t("startsAt")} (${zoneShort})`}><DatePicker id="cp-start" time label={`${t("startsAt")} (${zoneShort})`} value={draft.startsAt} onChange={(v) => setDraft({ ...draft, startsAt: v })} variant="field" /></Field>
            <Field id="cp-end" label={`${t("endsAt")} (${zoneShort})`}><DatePicker id="cp-end" time label={`${t("endsAt")} (${zoneShort})`} value={draft.endsAt} onChange={(v) => setDraft({ ...draft, endsAt: v })} variant="field" /></Field>
            {error && <p className="text-sm text-destructive sm:col-span-2" role="alert">{error}</p>}
            <div className="flex gap-2 sm:col-span-2">
              <Button size="sm" onClick={create} disabled={busy}>{busy && <Loader2 className="size-4 animate-spin" aria-hidden />} {t("save")}</Button>
              <Button size="sm" variant="ghost" onClick={() => { if (editor) return editor.onClose(false); setDraft(null); setError(null); }}>{t("cancel")}</Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Automatic discounts (store plan Phase 3): applied by the server at checkout with no code.

type AutoKind = AutoDiscountView["kind"];
const AUTO_KINDS: AutoKind[] = ["amount_off_over", "percent_off_over", "free_shipping_over", "buy_x_get_y", "prepaid"];
type AutoDraft = {
  id: string | null; version: number; name: string; kind: AutoKind; min: string; amount: string; percent: string; buy: string; get: string;
  products: string[]; active: boolean; startsAt: string; endsAt: string;
};
const blankAuto: AutoDraft = {
  id: null, version: 1, name: "", kind: "percent_off_over", min: "", amount: "", percent: "", buy: "2", get: "1", products: [], active: true,
  startsAt: "", endsAt: "",
};

function toAutoDraft(r: AutoDiscountView, currency: string, timeZone: string, copy: boolean): AutoDraft {
  return {
    id: copy ? null : r.id, version: r.version, name: copy ? `${r.name.slice(0, 77)} 2` : r.name, kind: r.kind,
    min: r.min_subtotal_minor ? minorText(r.min_subtotal_minor, currency) : "", amount: minorText(r.amount_minor, currency),
    percent: bpsToPercent(r.percent_bps), buy: String(r.buy_qty ?? 2), get: String(r.get_qty ?? 1), products: r.product_ids,
    active: copy ? true : r.active, startsAt: isoToZonedInput(r.starts_at, timeZone), endsAt: isoToZonedInput(r.ends_at, timeZone),
  };
}

/**
 * The API body for a draft, or null when a field is not valid. Each kind sends only its own fields. Start and end are read in
 * the workspace time zone.
 */
export function autoDiscountBody(draft: AutoDraft, currency: string, timeZone: string): Record<string, unknown> | null {
  const min = toMinor(draft.min, currency) ?? 0;
  const amount = toMinor(draft.amount, currency), percent = percentToBps(draft.percent);
  const wantsAmount = draft.kind === "amount_off_over" || (draft.kind === "prepaid" && amount !== null);
  const wantsPercent = draft.kind === "percent_off_over" || (draft.kind === "prepaid" && !wantsAmount);
  const buy = Number(draft.buy), get = Number(draft.get);
  const startsAt = zonedInputToIso(draft.startsAt, timeZone), endsAt = zonedInputToIso(draft.endsAt, timeZone);
  if (!draft.name.trim() || Number.isNaN(min) || startsAt === undefined || endsAt === undefined) return null;
  if (wantsAmount && (amount === null || Number.isNaN(amount) || amount < 1)) return null;
  if (wantsPercent && (percent === null || Number.isNaN(percent) || percent < 1)) return null;
  if (draft.kind === "prepaid" && amount !== null && percent !== null) return null;
  if (draft.kind === "buy_x_get_y" && ![buy, get].every((n) => Number.isInteger(n) && n >= 1 && n <= 20)) return null;
  return {
    name: draft.name.trim(), kind: draft.kind, min_subtotal_minor: min, active: draft.active,
    starts_at: startsAt, ends_at: endsAt,
    ...(wantsAmount ? { amount_minor: amount } : {}), ...(wantsPercent ? { percent_bps: percent } : {}),
    ...(draft.kind === "buy_x_get_y" ? { buy_qty: buy, get_qty: get, product_ids: draft.products } : {}),
  };
}

export function AutoDiscounts({ currency, canEdit, editor }: { currency: string; canEdit: boolean; editor?: RuleEditor<AutoDiscountView> }) {
  const t = useTranslations("Commerce.settings");
  const { timeZone, zoneShort } = useWorkspaceTime();
  const errorText = useErrorText();
  const [rules, setRules] = useState<AutoDiscountView[]>([]);
  const [products, setProducts] = useState<{ id: string; name: string }[]>([]);
  const [draft, setDraft] = useState<AutoDraft | null>(() => (editor ? (editor.item ? toAutoDraft(editor.item, currency, timeZone, editor.copy) : blankAuto) : null));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { failed, load: reload } = useCardLoad(useCallback(async () => {
    const r = await storeApi.autoDiscounts();
    if (r.ok) setRules(r.value);
    return r.ok ? { ok: true, status: 200 } : r;
  }, []));
  useReportDirty("auto-discount", draft !== null);
  useEffect(() => {
    if (canEdit) storeApi.productNames().then((r) => r.ok && setProducts(r.value)).catch(() => undefined);
  }, [canEdit]);

  const body = (r: AutoDiscountView, active: boolean) => ({
    expected_version: r.version, name: r.name, kind: r.kind, min_subtotal_minor: r.min_subtotal_minor, active, starts_at: r.starts_at, ends_at: r.ends_at,
    ...(r.amount_minor !== null ? { amount_minor: r.amount_minor } : {}), ...(r.percent_bps !== null ? { percent_bps: r.percent_bps } : {}),
    ...(r.kind === "buy_x_get_y" ? { buy_qty: r.buy_qty, get_qty: r.get_qty, product_ids: r.product_ids } : {}),
  });

  async function save() {
    if (!draft) return;
    const input = autoDiscountBody(draft, currency, timeZone);
    if (!input) return setError(t("errors.invalid"));
    setBusy(true);
    setError(null);
    try {
      const r = draft.id ? await storeApi.updateAutoDiscount(draft.id, { ...input, expected_version: draft.version }) : await storeApi.createAutoDiscount(input);
      if (!r.ok) {
        setError(errorText(r));
        if (r.code === "conflict") await reload();
        return;
      }
      if (editor) return editor.onClose(true);
      setDraft(null);
      await reload();
    } finally {
      setBusy(false);
    }
  }
  async function toggle(r: AutoDiscountView) {
    const res = await storeApi.updateAutoDiscount(r.id, body(r, !r.active));
    if (!res.ok) toast.error(errorText(res));
    await reload();
  }
  async function remove(id: string) {
    const res = await storeApi.deleteAutoDiscount(id);
    if (!res.ok) toast.error(errorText(res));
    await reload();
  }

  const describe = (r: AutoDiscountView) => {
    const what = r.kind === "buy_x_get_y" ? `${r.buy_qty} + ${r.get_qty}`
      : r.percent_bps !== null ? `${r.percent_bps / 100}%` : r.amount_minor !== null ? formatMoney(r.amount_minor, currency, { locale: "en" }) : "";
    const over = r.min_subtotal_minor > 0 ? t("autoOver", { amount: formatMoney(r.min_subtotal_minor, currency, { locale: "en" }) }) : "";
    return [t(`autoKinds.${r.kind}`), what, over].filter(Boolean).join(" · ");
  };
  const set = (patch: Partial<AutoDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("autoTitle")}</CardTitle>
        <CardDescription>{t("autoHelp")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!editor && rules.length === 0 && (failed ? <InlineError onRetry={() => void reload()} className="py-4" />
          : <p className="text-sm text-muted-foreground">{t("noAuto")}</p>)}
        <ul className="divide-y text-sm">
          {!editor && rules.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0"><span className="font-medium">{r.name}</span> · {describe(r)}</span>
              <span className="flex items-center gap-2">
                <label className="flex items-center gap-2">
                  <Switch checked={r.active} disabled={!canEdit} onCheckedChange={() => toggle(r)} aria-label={t("active")} /> {t("active")}
                </label>
                {canEdit && (
                  <>
                    <Button size="sm" variant="ghost" onClick={() => { setError(null); setDraft(toAutoDraft(r, currency, timeZone, false)); }}>{t("edit")}</Button>
                    <Button size="icon" variant="ghost" aria-label={t("delete")} onClick={() => remove(r.id)}><Trash2 className="size-4" aria-hidden /></Button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
        {canEdit && !draft && rules.length < 20 && (
          <Button variant="outline" size="sm" onClick={() => { setError(null); setDraft(blankAuto); }}><Plus className="size-4" aria-hidden /> {t("addAuto")}</Button>
        )}
        {draft && (
          <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2">
            <Field id="ad-name" label={t("autoName")}><Input id="ad-name" maxLength={80} value={draft.name} onChange={(e) => set({ name: e.target.value })} /></Field>
            <Field id="ad-kind" label={t("autoKind")}>
              <OptionSelect fit
                id="ad-kind"
                value={draft.kind}
                onValueChange={(v) => set({ kind: v as AutoKind })}
                className="w-full"
                options={[
                  ...AUTO_KINDS.map((k) => ({ value: k, label: t(`autoKinds.${k}`) })),
                ]}
              />
            </Field>
            {(draft.kind === "amount_off_over" || draft.kind === "prepaid") && (
              <Field id="ad-amount" label={t("autoAmount", { currency })} help={draft.kind === "prepaid" ? t("autoPrepaidHelp") : undefined}>
                <Input id="ad-amount" inputMode="decimal" value={draft.amount} onChange={(e) => set({ amount: e.target.value })} />
              </Field>
            )}
            {(draft.kind === "percent_off_over" || draft.kind === "prepaid") && (
              <Field id="ad-percent" label={t("autoPercent")}>
                <Input id="ad-percent" inputMode="decimal" value={draft.percent} onChange={(e) => set({ percent: e.target.value })} />
              </Field>
            )}
            {draft.kind === "buy_x_get_y" && (
              <>
                <Field id="ad-buy" label={t("buyQty")}><Input id="ad-buy" type="number" min={1} max={20} value={draft.buy} onChange={(e) => set({ buy: e.target.value })} /></Field>
                <Field id="ad-get" label={t("getQty")}><Input id="ad-get" type="number" min={1} max={20} value={draft.get} onChange={(e) => set({ get: e.target.value })} /></Field>
              </>
            )}
            <Field id="ad-min" label={t("minSubtotal", { currency })}><Input id="ad-min" inputMode="decimal" value={draft.min} onChange={(e) => set({ min: e.target.value })} /></Field>
            <Field id="ad-start" label={`${t("startsAt")} (${zoneShort})`}><DatePicker id="ad-start" time label={`${t("startsAt")} (${zoneShort})`} value={draft.startsAt} onChange={(v) => set({ startsAt: v })} variant="field" /></Field>
            <Field id="ad-end" label={`${t("endsAt")} (${zoneShort})`}><DatePicker id="ad-end" time label={`${t("endsAt")} (${zoneShort})`} value={draft.endsAt} onChange={(v) => set({ endsAt: v })} variant="field" /></Field>
            {draft.kind === "buy_x_get_y" && (
              <fieldset className="space-y-1 sm:col-span-2">
                <legend className="text-sm font-medium">{t("autoProducts")}</legend>
                <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
                  {products.map((p) => (
                    <label key={p.id} className="flex items-center gap-2 text-sm">
                      <Checkbox checked={draft.products.includes(p.id)}
                        onCheckedChange={(checked) => set({ products: checked ? [...draft.products, p.id].slice(0, 50) : draft.products.filter((id) => id !== p.id) })} />
                      {p.name}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {error && <p className="text-sm text-destructive sm:col-span-2" role="alert">{error}</p>}
            <div className="flex gap-2 sm:col-span-2">
              <Button size="sm" onClick={save} disabled={busy}>{busy && <Loader2 className="size-4 animate-spin" aria-hidden />} {t("save")}</Button>
              <Button size="sm" variant="ghost" onClick={() => { if (editor) return editor.onClose(false); setDraft(null); setError(null); }}>{t("cancel")}</Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
