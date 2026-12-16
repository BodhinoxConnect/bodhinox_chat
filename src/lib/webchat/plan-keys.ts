// V1.2 website chat: while WEBCHAT_ENABLED is off, the customer plan payloads (GET /api/account/plan,
// the pricing catalogue) leave out the plan keys of the switched features, so they carry exactly the
// keys they carried before. The customer plan components skip keys absent from the payload. The
// platform console does not use this: the owner always sees and sets every key.
import { SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import { webchatEnabled } from './config';

interface PlanKeyView {
  features?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  overridden?: { features: readonly string[]; limits: readonly string[] };
}

/** The view without web_chat / web_widgets while the switch is off; unchanged (same object) while it is on. */
export function withoutSwitchedPlanKeys<T extends PlanKeyView>(view: T, env: Record<string, string | undefined> = process.env): T {
  if (webchatEnabled(env)) return view;
  const features = new Set<string>(SWITCHED_PLAN_KEYS.features);
  const limits = new Set<string>(SWITCHED_PLAN_KEYS.limits);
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
