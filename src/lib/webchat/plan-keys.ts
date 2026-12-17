// Features behind a deploy switch (V1.2 website chat: WEBCHAT_ENABLED; v1.4-g shop_unbranded:
// SHOP_WHITE_LABEL_ENABLED): while a switch is off, the customer plan payloads (GET /api/account/plan,
// the pricing catalogue) leave out the plan keys of the switched features, so they carry exactly the
// keys they carried before. The customer plan components skip keys absent from the payload. The
// platform console does not use this: the owner always sees and sets every key.
import { SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import { shopWhiteLabelEnabled } from '@/lib/commerce/shop-branding-config';
import { webchatEnabled } from './config';

interface PlanKeyView {
  features?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  overridden?: { features: readonly string[]; limits: readonly string[] };
}

/** The view without the keys whose switch is off; unchanged (same object) while every switch is on. */
export function withoutSwitchedPlanKeys<T extends PlanKeyView>(view: T, env: Record<string, string | undefined> = process.env): T {
  const webchat = webchatEnabled(env), shop = shopWhiteLabelEnabled(env);
  if (webchat && shop) return view;
  const features = new Set<string>(SWITCHED_PLAN_KEYS.features.filter((key) => !(key === 'shop_unbranded' ? shop : webchat)));
  const limits = new Set<string>(webchat ? [] : SWITCHED_PLAN_KEYS.limits);
  const omit = (record: Record<string, unknown> | undefined, keys: Set<string>) =>
    record && Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)));
  const out: PlanKeyView = { ...view };
  if (view.features) out.features = omit(view.features, features);
  if (view.limits) out.limits = omit(view.limits, limits);
  if (view.usage) out.usage = omit(view.usage, limits);
  if (view.overridden) out.overridden = {
    ...view.overridden,
    features: view.overridden.features.filter((key) => !features.has(key)),
    limits: view.overridden.limits.filter((key) => !limits.has(key)),
  };
  return out as T;
}
