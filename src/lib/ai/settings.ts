// Workspace switches for the AI business assistant (ai_workspace_settings)
// and the one availability check every assistant feature runs first.
//
// A missing row means every feature is off. Turning a feature on is not
// enough to call a provider: the deployment kill switch (AI_ENABLED) must
// not be off, the workspace needs an active AI config with a key, the
// member's role must allow the feature, and the monthly limits must have room.

import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { AccountRole } from '@/lib/auth/roles';
import { can, type FeaturePermission } from '@/lib/auth/permissions';
import { getEntitlements } from '@/lib/billing/entitlements';
import { aiTokensUsed } from '@/lib/billing/limits';
import { aiDeploymentEnabled } from './gate';
import { keyConfigured } from './runtime';
import type { AiAssistFeature, AiFallbackReason } from './types';
import type { AiGoal } from '@/lib/flows/types';
import { autoReplyGoalsProblem, parseGoals } from './goal-rules';
import { parseHoldingMessage } from './holding-message-rules';
import { aiRewriteEnabled } from './assist/rewrite-flag';
import { parseBrandTone } from './assist/rewrite-rules';
import { voiceTranscriptsEnabled } from './transcribe/flag';
import { aiOrderTakingEnabled } from './rich-replies-flag';
import { aiContactDetailsEnabled } from './contact-details-flag';
import { aiCrmWriteEnabled } from './crm-reply-flags';
import { autoTranslateEnabled } from './auto-translate-flag';
import { WRITABLE_CONTACT_FIELDS } from '@/lib/contacts/writable-fields';

export interface AiWorkspaceSettings {
  summaries_enabled: boolean;
  suggestions_enabled: boolean;
  assessment_enabled: boolean;
  insights_enabled: boolean;
  /** Optional cap on AI tokens per IST month; null = only the plan limit applies. */
  monthly_token_cap: number | null;
  /** Stage 5 (5G): up to 3 ordered goals for the Instagram AI auto-reply; [] is today's behaviour. */
  instagram_goals: AiGoal[];
  /** Auto-labelling of new conversations. */
  labelling_enabled: boolean;
  /** Translate customer messages for staff, and staff drafts back. */
  translation_enabled: boolean;
  /** The team language translation targets (TRANSLATION_LANGUAGES). */
  translation_language: TranslationLanguage;
  /** Hand sensitive (health) questions to a person in every conversation. */
  route_to_staff_enabled: boolean;
  /** When false, monthly_token_cap no longer stops the assistant features (the plan limit always does). */
  pause_at_cap: boolean;
  /** The workspace's holding message (V1 batch A); null = the standard message in the workspace language. */
  holding_message: string | null;
  /** Polish the typed message in the inbox (v1.3-g); does nothing while AI_REWRITE_ENABLED is off. */
  rewrite_enabled: boolean;
  /** The writing style of Polish > Brand tone (1-300 characters); null = not offered. */
  rewrite_brand_tone: string | null;
  /** Write out customer voice notes (v1.5-a); does nothing while VOICE_TRANSCRIPTS_ENABLED is off. */
  transcripts_enabled: boolean;
  /** The AI may take orders for goods that ship (left-d); does nothing while AI_ORDER_TAKING_ENABLED is off. */
  goods_orders_enabled: boolean;
  /** Read contact details from call transcripts (v3.4-b); does nothing while AI_CONTACT_DETAILS_V2_ENABLED is off. */
  call_details_enabled: boolean;
  /** What it looks for: name, email, company or custom:<custom field id>, at most MAX_CALL_DETAIL_FIELDS. */
  call_detail_fields: string[];
  /** Translate every incoming message (v3.4-c); needs translation_enabled, does nothing while AI_AUTO_TRANSLATE_ENABLED is off. */
  auto_translate_enabled: boolean;
  /** At most how many messages a day (IST) are translated by themselves, 1 to MAX_AUTO_TRANSLATE_DAILY. */
  auto_translate_daily_limit: number;
  updated_at: string | null;
}

/** Largest daily limit of automatic translation (DB CHECK ai_workspace_settings_auto_translate_daily_limit_check). */
export const MAX_AUTO_TRANSLATE_DAILY = 10_000;

/** Most fields call transcripts are read for. */
export const MAX_CALL_DETAIL_FIELDS = 10;
const CUSTOM_FIELD = /^custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A field the AI may fill from a call: never the phone number or consent. */
export const isCallDetailField = (field: unknown): field is string =>
  typeof field === 'string' && ((WRITABLE_CONTACT_FIELDS as readonly string[]).includes(field) || CUSTOM_FIELD.test(field));

export type AiToggleKey = 'summaries_enabled' | 'suggestions_enabled' | 'assessment_enabled' | 'insights_enabled'
  | 'labelling_enabled' | 'translation_enabled' | 'route_to_staff_enabled' | 'pause_at_cap' | 'rewrite_enabled' | 'transcripts_enabled' | 'goods_orders_enabled' | 'call_details_enabled' | 'auto_translate_enabled';
export const AI_TOGGLE_KEYS: readonly AiToggleKey[] = ['summaries_enabled', 'suggestions_enabled', 'assessment_enabled', 'insights_enabled',
  'labelling_enabled', 'translation_enabled', 'route_to_staff_enabled', 'pause_at_cap', 'rewrite_enabled', 'transcripts_enabled', 'goods_orders_enabled', 'call_details_enabled', 'auto_translate_enabled'];

/** Team languages for translation (DB CHECK ai_workspace_settings_translation_language_check). */
export const TRANSLATION_LANGUAGES = ['en', 'hi', 'te', 'ta', 'mr', 'kn', 'ml', 'bn', 'gu', 'pa', 'es', 'pt', 'ko', 'fr', 'de', 'ar'] as const;
export type TranslationLanguage = (typeof TRANSLATION_LANGUAGES)[number];
/** English names for prompts (the UI shows translated names). */
export const TRANSLATION_LANGUAGE_NAMES: Record<TranslationLanguage, string> = {
  en: 'English', hi: 'Hindi', te: 'Telugu', ta: 'Tamil', mr: 'Marathi', kn: 'Kannada', ml: 'Malayalam', bn: 'Bengali',
  gu: 'Gujarati', pa: 'Punjabi', es: 'Spanish', pt: 'Portuguese', ko: 'Korean', fr: 'French', de: 'German', ar: 'Arabic',
};

export const DEFAULT_AI_SETTINGS: AiWorkspaceSettings = {
  summaries_enabled: false,
  suggestions_enabled: false,
  assessment_enabled: false,
  insights_enabled: false,
  monthly_token_cap: null,
  instagram_goals: [],
  labelling_enabled: false,
  translation_enabled: false,
  translation_language: 'en',
  route_to_staff_enabled: false,
  pause_at_cap: true,
  holding_message: null,
  rewrite_enabled: false,
  rewrite_brand_tone: null,
  transcripts_enabled: false,
  goods_orders_enabled: false,
  call_details_enabled: false,
  call_detail_fields: [...WRITABLE_CONTACT_FIELDS],
  auto_translate_enabled: false,
  auto_translate_daily_limit: 500,
  updated_at: null,
};

/** The switch each feature needs. null: none of its own (crm_proposals has the admin's list of fields, crm_connections.ai_write_fields). */
export const FEATURE_TOGGLE: Record<AiAssistFeature, AiToggleKey | null> = {
  summary: 'summaries_enabled',
  suggest: 'suggestions_enabled',
  assess: 'assessment_enabled',
  insights: 'insights_enabled',
  label: 'labelling_enabled',
  translate: 'translation_enabled',
  rewrite: 'rewrite_enabled',
  call_details: 'call_details_enabled',
  crm_proposals: null,
};

/** The permission each feature needs (role ceiling plus workspace restrictions). */
export const FEATURE_PERMISSION: Record<AiAssistFeature, FeaturePermission> = {
  summary: 'ai.assist',
  suggest: 'ai.assist',
  assess: 'ai.assess',
  insights: 'ai.insights',
  label: 'ai.assist',
  translate: 'ai.assist',
  rewrite: 'ai.assist',
  call_details: 'ai.assist',
  crm_proposals: 'ai.assist',
};

/** Largest workspace token cap accepted (fits bigint and a JS safe integer). */
export const MAX_MONTHLY_TOKEN_CAP = 1_000_000_000_000;

interface SettingsRow {
  summaries_enabled: boolean;
  suggestions_enabled: boolean;
  assessment_enabled: boolean;
  insights_enabled: boolean;
  monthly_token_cap: bigint | null;
  instagram_goals: unknown;
  labelling_enabled: boolean;
  translation_enabled: boolean;
  translation_language: string;
  route_to_staff_enabled: boolean;
  pause_at_cap: boolean;
  holding_message: string | null;
  rewrite_enabled: boolean;
  rewrite_brand_tone: string | null;
  transcripts_enabled: boolean;
  goods_orders_enabled: boolean;
  call_details_enabled: boolean;
  call_detail_fields: unknown;
  auto_translate_enabled: boolean;
  auto_translate_daily_limit: number;
  updated_at: Date | null;
}

const toSettings = (row: SettingsRow | undefined): AiWorkspaceSettings => row
  ? {
    summaries_enabled: row.summaries_enabled,
    suggestions_enabled: row.suggestions_enabled,
    assessment_enabled: row.assessment_enabled,
    insights_enabled: row.insights_enabled,
    monthly_token_cap: row.monthly_token_cap === null ? null : Number(row.monthly_token_cap),
    instagram_goals: parseGoals(row.instagram_goals),
    labelling_enabled: row.labelling_enabled === true,
    translation_enabled: row.translation_enabled === true,
    translation_language: (TRANSLATION_LANGUAGES as readonly string[]).includes(row.translation_language)
      ? (row.translation_language as TranslationLanguage) : 'en',
    route_to_staff_enabled: row.route_to_staff_enabled === true,
    pause_at_cap: row.pause_at_cap !== false,
    holding_message: row.holding_message ?? null,
    rewrite_enabled: row.rewrite_enabled === true,
    rewrite_brand_tone: row.rewrite_brand_tone ?? null,
    transcripts_enabled: row.transcripts_enabled === true,
    goods_orders_enabled: row.goods_orders_enabled === true,
    call_details_enabled: row.call_details_enabled === true,
    call_detail_fields: (Array.isArray(row.call_detail_fields) ? row.call_detail_fields : []).filter(isCallDetailField).slice(0, MAX_CALL_DETAIL_FIELDS),
    auto_translate_enabled: row.auto_translate_enabled === true,
    auto_translate_daily_limit: row.auto_translate_daily_limit ?? DEFAULT_AI_SETTINGS.auto_translate_daily_limit,
    updated_at: row.updated_at ? row.updated_at.toISOString() : null,
  }
  : { ...DEFAULT_AI_SETTINGS, instagram_goals: [], call_detail_fields: [...DEFAULT_AI_SETTINGS.call_detail_fields] };

/** The workspace's switches (all off when there is no row). Inside the caller's tenant transaction. */
export async function readAiSettings(tx: TenantTransaction, accountId: string): Promise<AiWorkspaceSettings> {
  const rows = await tx.$queryRaw<SettingsRow[]>`SELECT summaries_enabled, suggestions_enabled, assessment_enabled, insights_enabled,
    monthly_token_cap, instagram_goals, labelling_enabled, translation_enabled, translation_language, route_to_staff_enabled,
    pause_at_cap, holding_message, rewrite_enabled, rewrite_brand_tone, transcripts_enabled, goods_orders_enabled,
    call_details_enabled, call_detail_fields, auto_translate_enabled, auto_translate_daily_limit, updated_at FROM ai_workspace_settings WHERE account_id=${accountId}::uuid`;
  return toSettings(rows[0]);
}

export type AiSettingsPatch = Partial<Pick<AiWorkspaceSettings, AiToggleKey | 'monthly_token_cap' | 'instagram_goals' | 'translation_language' | 'holding_message' | 'rewrite_brand_tone' | 'call_detail_fields' | 'auto_translate_daily_limit'>>;

/**
 * Upserts the given switches as `ctx.userId` and audits 'ai.settings_updated'
 * (the changed keys and values only). RLS requires an admin. Inside the
 * caller's tenant transaction.
 */
export async function writeAiSettings(
  tx: TenantTransaction,
  ctx: { accountId: string; userId: string },
  patch: AiSettingsPatch,
): Promise<AiWorkspaceSettings> {
  const current = await readAiSettings(tx, ctx.accountId);
  const next = { ...current, ...patch };
  const cap = next.monthly_token_cap === null ? null : BigInt(next.monthly_token_cap);
  await tx.$executeRaw`INSERT INTO ai_workspace_settings(account_id, summaries_enabled, suggestions_enabled, assessment_enabled,
      insights_enabled, monthly_token_cap, instagram_goals, labelling_enabled, translation_enabled, translation_language,
      route_to_staff_enabled, pause_at_cap, holding_message, rewrite_enabled, rewrite_brand_tone, transcripts_enabled, goods_orders_enabled,
      call_details_enabled, call_detail_fields, auto_translate_enabled, auto_translate_daily_limit, updated_by)
    VALUES(${ctx.accountId}::uuid, ${next.summaries_enabled}, ${next.suggestions_enabled}, ${next.assessment_enabled},
      ${next.insights_enabled}, ${cap}::bigint, ${JSON.stringify(next.instagram_goals)}::jsonb, ${next.labelling_enabled},
      ${next.translation_enabled}, ${next.translation_language}, ${next.route_to_staff_enabled}, ${next.pause_at_cap},
      ${next.holding_message}, ${next.rewrite_enabled}, ${next.rewrite_brand_tone}, ${next.transcripts_enabled}, ${next.goods_orders_enabled},
      ${next.call_details_enabled}, ${JSON.stringify(next.call_detail_fields)}::jsonb, ${next.auto_translate_enabled},
      ${next.auto_translate_daily_limit}::int, ${ctx.userId}::uuid)
    ON CONFLICT (account_id) DO UPDATE SET summaries_enabled=EXCLUDED.summaries_enabled,
      suggestions_enabled=EXCLUDED.suggestions_enabled, assessment_enabled=EXCLUDED.assessment_enabled,
      insights_enabled=EXCLUDED.insights_enabled, monthly_token_cap=EXCLUDED.monthly_token_cap,
      instagram_goals=EXCLUDED.instagram_goals, labelling_enabled=EXCLUDED.labelling_enabled,
      translation_enabled=EXCLUDED.translation_enabled, translation_language=EXCLUDED.translation_language,
      route_to_staff_enabled=EXCLUDED.route_to_staff_enabled, pause_at_cap=EXCLUDED.pause_at_cap,
      holding_message=EXCLUDED.holding_message, rewrite_enabled=EXCLUDED.rewrite_enabled,
      rewrite_brand_tone=EXCLUDED.rewrite_brand_tone, transcripts_enabled=EXCLUDED.transcripts_enabled,
      goods_orders_enabled=EXCLUDED.goods_orders_enabled, call_details_enabled=EXCLUDED.call_details_enabled,
      call_detail_fields=EXCLUDED.call_detail_fields, auto_translate_enabled=EXCLUDED.auto_translate_enabled,
      auto_translate_daily_limit=EXCLUDED.auto_translate_daily_limit, updated_by=EXCLUDED.updated_by`;
  // Audited by key and value; goals by their types only (a link is the author's, but kept out of the log),
  // the holding message and the brand tone as 'set' or 'cleared' (never their text).
  const changed = Object.fromEntries(Object.entries(patch)
    .filter(([k, v]) => JSON.stringify(current[k as keyof AiWorkspaceSettings]) !== JSON.stringify(v))
    .map(([k, v]) => [k, k === 'instagram_goals' ? (v as AiGoal[]).map((g) => g.type)
      : k === 'holding_message' || k === 'rewrite_brand_tone' ? (v === null ? 'cleared' : 'set') : v]));
  if (Object.keys(changed).length)
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, 'ai.settings_updated', ${ctx.accountId}, ${JSON.stringify(changed)}::jsonb)`;
  return readAiSettings(tx, ctx.accountId);
}

/**
 * The patch in `body`, or null when anything in it is invalid or nothing is set. While AI_REWRITE_ENABLED is
 * off the Polish keys are ignored like any unknown key, so a workspace cannot be set up before the switch is on;
 * transcripts_enabled likewise while VOICE_TRANSCRIPTS_ENABLED is off, goods_orders_enabled while AI_ORDER_TAKING_ENABLED is, and the two
 * call detail keys while AI_CONTACT_DETAILS_V2_ENABLED is, and the two auto_translate keys while AI_AUTO_TRANSLATE_ENABLED is.
 */
export function parseSettingsPatch(body: unknown): AiSettingsPatch | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  const patch: AiSettingsPatch = {};
  const polish = aiRewriteEnabled();
  const transcripts = voiceTranscriptsEnabled();
  const goodsOrders = aiOrderTakingEnabled();
  const callDetails = aiContactDetailsEnabled();
  const autoTranslate = autoTranslateEnabled();
  for (const key of AI_TOGGLE_KEYS) {
    if (!(key in input) || (key === 'rewrite_enabled' && !polish) || (key === 'transcripts_enabled' && !transcripts)
      || (key === 'goods_orders_enabled' && !goodsOrders) || (key === 'call_details_enabled' && !callDetails)
      || (key === 'auto_translate_enabled' && !autoTranslate)) continue;
    if (typeof input[key] !== 'boolean') return null;
    patch[key] = input[key] as boolean;
  }
  if ('monthly_token_cap' in input) {
    const cap = input.monthly_token_cap;
    if (cap === null) patch.monthly_token_cap = null;
    else if (typeof cap === 'number' && Number.isSafeInteger(cap) && cap > 0 && cap <= MAX_MONTHLY_TOKEN_CAP) patch.monthly_token_cap = cap;
    else return null;
  }
  if ('translation_language' in input) {
    if (!(TRANSLATION_LANGUAGES as readonly unknown[]).includes(input.translation_language)) return null;
    patch.translation_language = input.translation_language as TranslationLanguage;
  }
  if ('holding_message' in input) {
    const parsed = parseHoldingMessage(input.holding_message);
    if (!parsed.ok) return null;
    patch.holding_message = parsed.value;
  }
  if (polish && 'rewrite_brand_tone' in input) {
    const parsed = parseBrandTone(input.rewrite_brand_tone);
    if (!parsed.ok) return null;
    patch.rewrite_brand_tone = parsed.value;
  }
  if (callDetails && 'call_detail_fields' in input) {
    const fields = input.call_detail_fields;
    if (!Array.isArray(fields) || fields.length > MAX_CALL_DETAIL_FIELDS || !fields.every(isCallDetailField) || new Set(fields).size !== fields.length)
      return null;
    patch.call_detail_fields = [...fields];
  }
  if (autoTranslate && 'auto_translate_daily_limit' in input) {
    const limit = input.auto_translate_daily_limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_AUTO_TRANSLATE_DAILY) return null;
    patch.auto_translate_daily_limit = limit;
  }
  if ('instagram_goals' in input) {
    if (autoReplyGoalsProblem(input.instagram_goals) !== null) return null;
    // Only the known fields of each goal are kept.
    patch.instagram_goals = (input.instagram_goals as AiGoal[]).map((g): AiGoal => g.type === 'share_link'
      ? { type: 'share_link', url: g.url, ...(g.label ? { label: g.label } : {}) }
      : g.type === 'grow_followers' ? { type: 'grow_followers' } : { type: 'capture_lead', fields: [...g.fields], on_refusal: g.on_refusal });
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * True when this month's tokens are used up: the plan limit always counts;
 * the workspace's own cap counts only while pause_at_cap is on.
 */
export async function budgetUsedUp(tx: TenantTransaction, accountId: string, settings?: AiWorkspaceSettings): Promise<boolean> {
  const s = settings ?? await readAiSettings(tx, accountId);
  const used = await aiTokensUsed(tx, accountId);
  const limit = (await getEntitlements(tx, accountId)).limits.ai_tokens_monthly;
  return (limit !== null && used >= limit) || (s.pause_at_cap && s.monthly_token_cap !== null && used >= s.monthly_token_cap);
}

/**
 * True when the workspace has an active AI config with a usable chat key (no decryption, no provider
 * call): its own key, Gemini's server key, or for Bodhinox AI (key_mode 'managed') the platform's chat
 * settings (the plan check is reserveAi's).
 */
export async function aiConfigured(tx: TenantTransaction, accountId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ provider: string; has_key: boolean; is_active: boolean; key_mode: string }[]>(Prisma.sql`
    SELECT provider, (api_key IS NOT NULL AND api_key <> '') AS has_key, is_active, key_mode FROM ai_configs WHERE account_id=${accountId}::uuid`);
  const row = rows[0];
  if (!row || !row.is_active) return false;
  return keyConfigured(row);
}

export type AiUnavailableReason = Extract<AiFallbackReason, 'deployment_off' | 'not_configured' | 'feature_off' | 'no_permission' | 'quota'>;
export type AiAvailability = { ok: true } | { ok: false; reason: AiUnavailableReason };

/**
 * May this member use this assistant feature now? Checks, in order: the
 * deployment kill switch, the member's permission, the workspace switch, an
 * active AI config with a key, and that this month's token limits are not
 * already used up. Makes no provider call. Inside the caller's tenant
 * transaction; jobs pass role 'owner' and recheck the requester themselves.
 */
export async function isAiFeatureAvailable(
  tx: TenantTransaction,
  ctx: { accountId: string; role?: AccountRole | null },
  feature: AiAssistFeature,
): Promise<AiAvailability> {
  if (!aiDeploymentEnabled()) return { ok: false, reason: 'deployment_off' };
  if (feature === 'rewrite' && !aiRewriteEnabled()) return { ok: false, reason: 'deployment_off' };
  if (feature === 'call_details' && !aiContactDetailsEnabled()) return { ok: false, reason: 'deployment_off' };
  if (feature === 'crm_proposals' && !aiCrmWriteEnabled()) return { ok: false, reason: 'deployment_off' };
  if (!ctx.role || !(await can(tx, { accountId: ctx.accountId, role: ctx.role }, FEATURE_PERMISSION[feature])))
    return { ok: false, reason: 'no_permission' };
  const settings = await readAiSettings(tx, ctx.accountId);
  const toggle = FEATURE_TOGGLE[feature];
  if (toggle && !settings[toggle]) return { ok: false, reason: 'feature_off' };
  if (!(await aiConfigured(tx, ctx.accountId))) return { ok: false, reason: 'not_configured' };
  if (await budgetUsedUp(tx, ctx.accountId, settings)) return { ok: false, reason: 'quota' };
  return { ok: true };
}
