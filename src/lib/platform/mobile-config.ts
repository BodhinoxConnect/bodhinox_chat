// What the phone app may show this member: one table from feature name to its checks, read by
// GET /api/account/mobile-config. A feature is true only when its server switch is on, the plan
// includes it, and the member's role and permissions allow it. A tool whose reads answer on every
// plan (campaigns, ads, the AI agent) stays true after a downgrade, so results and Cancel stay
// reachable; the app takes what may be created from GET /api/account/plan. The answer carries plain
// booleans: never a switch's name, a reason, a key or anything about another workspace.
// This only hides what would not work; every route keeps its own checks.

import { Prisma } from '@prisma/client';
import { canGenerateImages } from '@/lib/ai/ad-creative';
import { aiRewriteEnabled } from '@/lib/ai/assist/rewrite-flag';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import { keyConfigured } from '@/lib/ai/runtime';
import { readAiSettings } from '@/lib/ai/settings';
import { voiceTranscriptsEnabled } from '@/lib/ai/transcribe/flag';
import type { AiKeyMode, AiProvider } from '@/lib/ai/types';
import { ipAllowlistEnabled } from '@/lib/auth/ip-allowlist-config';
import { effectivePermission, listRestrictions, restrictionKeys, type FeaturePermission } from '@/lib/auth/permissions';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { getEntitlements } from '@/lib/billing/entitlements';
import type { Feature } from '@/lib/billing/entitlements-catalogue';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { whatsappConsentSettingsEnabled } from '@/lib/contacts/consent-settings';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { inboxCollisionEnabled } from '@/lib/inbox/conversation-presence-shared';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { spamProtectionEnabled, whatsappBlockEnabled } from '@/lib/inbox/spam/config';
import { metaAdsStatus } from '@/lib/meta-ads/config';
import { handoffLive } from '@/lib/mobile/handoff';
import { isDemoWorkspaceIn } from '@/lib/platform/demo';
import { khagaSupportEnabled } from '@/lib/support/enabled';

/** The workspace's AI setup, as far as the features below need it. */
interface AiFacts {
  /** Summaries, suggested replies or translation is turned on, and the AI has a key to run on. */
  assist: boolean;
  /** Polish is turned on, and the AI has a key to run on. */
  rewrite: boolean;
  /** The provider can make pictures (never on the platform's own key). */
  images: boolean;
}

interface Facts { accountId: string; ai: AiFacts; demo: boolean }

interface Rule {
  /** The lowest role that may open it. */
  role: AccountRole;
  /** Only for a feature that does nothing at all without it; not for one that can still be read. */
  plan?: Feature;
  permission?: FeaturePermission;
  /** The server switch and the workspace's own setup; absent = always on. */
  on?: (facts: Facts) => boolean;
}

const always = (role: AccountRole): Rule => ({ role });
/** The server cannot do this yet. The change that adds it replaces the rule with the real checks. */
const notYet: Rule = { role: 'viewer', on: () => false };

const support: Rule = { role: 'viewer', on: ({ accountId }) => khagaSupportEnabled(accountId) };
const ads: Rule = { role: 'viewer', on: () => metaAdsStatus().enabled };

const RULES = {
  // Contacts, inbox tools and the member's own pages.
  whatsapp_number: always('viewer'),
  notifications: always('viewer'),
  saved_replies: always('viewer'),
  labels: always('viewer'),
  segments: always('viewer'),
  lists: always('viewer'),
  import_contacts: always('agent'),
  profile: always('viewer'),
  devices: always('viewer'),
  two_step: always('viewer'),
  needs_review: always('admin'),
  // Campaigns, analytics and workspace settings.
  campaigns: always('viewer'),
  templates: always('viewer'),
  analytics: always('viewer'),
  team: always('viewer'),
  tags: always('viewer'),
  attributes: always('viewer'),
  chat_settings: always('viewer'),
  campaign_settings: always('admin'),
  opt_ins: { role: 'viewer', on: () => whatsappConsentSettingsEnabled() },
  chat_links: { role: 'agent', on: () => chatSourceTrackingEnabled() },
  plan_usage: always('viewer'),
  billing_details: { role: 'admin', permission: 'settings.billing' },
  allowed_addresses: { role: 'owner', on: () => ipAllowlistEnabled() },
  // Automation, AI, ads, payments and help.
  automations: always('viewer'),
  ai_agent: { role: 'viewer', on: () => aiDeploymentEnabled() },
  assistant: support,
  support,
  feedback: support,
  create_image: { role: 'agent', plan: 'ai_assistant', permission: 'ai.assist',
    on: ({ ai }) => process.env.AI_MEMBER_IMAGES_ENABLED === 'true' && ai.images },
  payments: always('agent'),
  ads,
  ad_leads: ads,
  integrations: always('viewer'),
  connect_number: always('admin'),
  language: always('viewer'),
  // Parts of the inbox.
  spam: { role: 'viewer', on: () => spamProtectionEnabled() },
  whatsapp_block: { role: 'agent', on: () => whatsappBlockEnabled() },
  hide_message: { role: 'agent', on: () => hideMessagesEnabled() },
  transcripts: { role: 'viewer', on: () => voiceTranscriptsEnabled() },
  collision: { role: 'viewer', on: () => inboxCollisionEnabled() },
  ai_rewrite: { role: 'agent', plan: 'ai_assistant', permission: 'ai.assist', on: ({ ai }) => aiRewriteEnabled() && ai.rewrite },
  ai_assist: { role: 'agent', plan: 'ai_assistant', permission: 'ai.assist', on: ({ ai }) => ai.assist },
  push: notYet,
  keyed_sends: notYet,
  keyed_schedule: notYet,
  bulk_consent: notYet,
  contact_source: notYet,
  import_history: notYet,
  quick_reply_media: notYet,
  display_name: notYet,
  usage_by_day: notYet,
  badge_apply: notYet,
  // The checks of POST /api/meta-ads/connect, which the hand-off page repeats.
  handoff_meta_ads: { role: 'admin', plan: 'meta_ads', on: ({ demo }) => handoffLive('meta_ads') && !demo },
  // The checks of POST /api/whatsapp/embedded-signup; the plan's number limit is only known once a number is picked.
  handoff_whatsapp_signup: { role: 'admin', on: ({ demo }) => handoffLive('whatsapp_signup') && !demo },
  handoff_integration: notYet,
  ad_request_key: notYet,
  support_actions: notYet,
  sign_up: notYet,
  google_sign_in: notYet,
} satisfies Record<string, Rule>;

export type MobileFeature = keyof typeof RULES;
export const MOBILE_FEATURES = Object.keys(RULES) as MobileFeature[];

export interface MobileConfig {
  /** The oldest app version still supported (x.y.z); '' = no minimum. */
  min_version: string;
  features: Record<MobileFeature, boolean>;
}

/** MOBILE_MIN_VERSION when it is exactly x.y.z; anything else means no minimum, so a typo locks nobody out. */
export function mobileMinVersion(env: Record<string, string | undefined> = process.env): string {
  const value = (env.MOBILE_MIN_VERSION ?? '').trim();
  return /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value) ? value : '';
}

async function aiFacts(tx: TenantTransaction, accountId: string): Promise<AiFacts> {
  // Whether a key is stored, never the key.
  const [row] = await tx.$queryRaw<{ provider: AiProvider; key_mode: AiKeyMode; is_active: boolean; has_key: boolean }[]>(Prisma.sql`
    SELECT provider, key_mode, is_active, (api_key IS NOT NULL AND api_key <> '') AS has_key
    FROM ai_configs WHERE account_id=${accountId}::uuid`);
  if (!row?.is_active || !(await keyConfigured(row))) return { assist: false, rewrite: false, images: false };
  const settings = await readAiSettings(tx, accountId);
  return {
    assist: settings.summaries_enabled || settings.suggestions_enabled || settings.translation_enabled,
    rewrite: settings.rewrite_enabled,
    images: canGenerateImages({ provider: row.provider, keyMode: row.key_mode }),
  };
}

/** The member comes from the live session, never from the request. */
export async function mobileConfig(member: { accountId: string; userId: string; role: AccountRole }): Promise<MobileConfig> {
  const { accountId, role } = member;
  return withTenant(member, async (tx) => {
    const plan = (await getEntitlements(tx, accountId)).features;
    const restricted = restrictionKeys(await listRestrictions(tx, accountId));
    const facts: Facts = { accountId, ai: await aiFacts(tx, accountId), demo: await isDemoWorkspaceIn(tx, accountId) };
    const allowed = (rule: Rule) => hasMinRole(role, rule.role)
      && (!rule.plan || plan[rule.plan])
      && (!rule.permission || effectivePermission(role, rule.permission, restricted))
      && (!rule.on || rule.on(facts));
    return {
      min_version: mobileMinVersion(),
      features: Object.fromEntries(MOBILE_FEATURES.map((name) => [name, allowed(RULES[name])])) as MobileConfig['features'],
    };
  });
}
