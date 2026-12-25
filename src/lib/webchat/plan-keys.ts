// Features behind a deploy switch (V1.2 website chat: WEBCHAT_ENABLED; v1.4-g shop_unbranded:
// SHOP_WHITE_LABEL_ENABLED; v2.4-e1 link_page_plus and fix-h link_page: LINK_PAGE_V2_ENABLED;
// ca1-a voice_agent and its two limits: VOICE_AGENT_ENABLED): while a switch is off, the customer plan payloads (GET /api/account/plan,
// the pricing catalogue) leave out the plan keys of the switched features, so they carry exactly the
// keys they carried before. The customer plan components skip keys absent from the payload. The
// platform console does not use this: the owner always sees and sets every key.
// The voice limits are also left out when the view does not have voice_agent: a missing limit reads as unlimited, and
// nobody may be promised unlimited AI calling. So are included minutes without a number, which count as none.
import { SWITCHED_PLAN_KEYS } from '@/lib/billing/entitlements-catalogue';
import { linkPageV2Enabled } from '@/lib/commerce/link-page-config';
import { shopWhiteLabelEnabled } from '@/lib/commerce/shop-branding-config';
import { voiceAgentEnabled } from '@/lib/voice/flag';
import { webchatEnabled } from './config';

interface PlanKeyView {
  features?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  overridden?: { features: readonly string[]; limits: readonly string[] };
}

/** Whether customers may not see (or be warned about) a voice limit: the switch is off, or the workspace has no voice_agent. */
export const voiceLimitHidden = (key: string, hasVoice: boolean, env: Record<string, string | undefined> = process.env): boolean =>
  (key === 'voice_lines' || key === 'voice_minutes_included') && !(hasVoice && voiceAgentEnabled(env));

/** The view without the keys whose switch is off; unchanged (same object) while every switch is on and it has voice_agent with a number of minutes. */
export function withoutSwitchedPlanKeys<T extends PlanKeyView>(view: T, env: Record<string, string | undefined> = process.env): T {
  const webchat = webchatEnabled(env);
  const voice = view.features?.voice_agent === true;
  // A key with its own switch; every other switched key follows WEBCHAT_ENABLED.
  const own: Record<string, boolean> = { shop_unbranded: shopWhiteLabelEnabled(env), link_page_plus: linkPageV2Enabled(env),
    link_page: linkPageV2Enabled(env), voice_agent: voiceAgentEnabled(env),
    voice_lines: !voiceLimitHidden('voice_lines', voice, env), voice_minutes_included: !voiceLimitHidden('voice_minutes_included', voice, env) && view.limits?.voice_minutes_included !== null };
  if (webchat && Object.values(own).every(Boolean)) return view;
  const features = new Set<string>(SWITCHED_PLAN_KEYS.features.filter((key) => !(own[key] ?? webchat)));
  const limits = new Set<string>(SWITCHED_PLAN_KEYS.limits.filter((key) => !(own[key] ?? webchat)));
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
